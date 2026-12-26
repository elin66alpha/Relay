import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:relay_core/core/backend/backend_client.dart';
import 'package:relay_core/core/i18n/app_strings.dart';
import 'package:relay_core/core/models/agent_session.dart';
import 'package:relay_core/core/models/chat_message.dart';
import 'package:relay_core/core/models/cli_agent.dart';
import 'package:relay_core/core/models/machine_credential.dart';
import 'package:relay_core/core/settings/app_settings_controller.dart';
import 'package:relay_core/features/chat/ask_card.dart';
import 'package:relay_core/features/chat/bot_chat_controller.dart';
import 'package:relay_core/features/quota/quota_controller.dart';
import 'package:shared_preferences/shared_preferences.dart';

const Map<String, Object?> _ask = <String, Object?>{
  'id': 'ask-1',
  'kind': 'question',
  'questions': <Object?>[
    <String, Object?>{
      'question': 'Which color?',
      'multiSelect': false,
      'options': <Object?>[
        <String, Object?>{'label': 'Red', 'description': 'Warm'},
        <String, Object?>{'label': 'Blue'},
      ],
    },
  ],
};

void main() {
  Future<BotChatController> open(
    _Backend backend, {
    String agent = 'claude',
  }) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final QuotaController quota = QuotaController(backendClient: backend);
    final BotChatController controller = BotChatController(
      backendClient: backend,
      quotaController: quota,
    );
    addTearDown(controller.disposeController);
    addTearDown(quota.dispose);
    await controller.loadFor(
      defaultCliAgents.firstWhere((CliAgent cli) => cli.key == agent),
      _machine,
    );
    controller.connectEvents();
    await pumpEventQueue();
    return controller;
  }

  test(
      'Codex switches reload Main and a remote switch restores the previous history',
      () async {
    final _Backend backend = _Backend()..space = 'personal';
    final BotChatController chat = await open(backend, agent: 'codex');
    expect(chat.codexSpaces.active!.personal, isTrue);
    expect(chat.messages.single.content, 'personal');
    await chat.switchCodexSpace('personal', 'work');
    expect(chat.codexSpaces.active!.personal, isFalse);
    expect(chat.messages.single.content, 'work');
    expect(chat.switchingSpace, isFalse);
    backend.space = 'personal';
    backend.emitShared(
      'codex_workspace_changed',
      'main',
      <String, Object?>{'activeId': 'personal'},
    );
    await pumpEventQueue();
    expect(chat.messages.single.content, 'personal');
    expect(chat.codexSpaceId, 'personal');
    backend.fail = BackendException('busy', code: 'CODEX_BUSY');
    await expectLater(
      chat.switchCodexSpace('personal', 'work'),
      throwsA(isA<BackendException>()),
    );
    await pumpEventQueue();
    expect(chat.switchingSpace, isFalse);
    expect(chat.codexSpaceId, 'personal');
    expect(chat.messages.single.content, 'personal');
  });

  // Starts a turn that streams until the test ends it.
  Future<BotChatController> openWithTurn(
    _Backend backend, {
    String agent = 'claude',
  }) async {
    final BotChatController controller = await open(backend, agent: agent);
    unawaited(controller.sendUserText('hello'));
    await pumpEventQueue();
    expect(controller.isThinking, isTrue);
    return controller;
  }

  test('typed text answers the open question, and joins the queue once closed',
      () async {
    final _Backend backend = _Backend();
    final BotChatController controller = await openWithTurn(backend);
    backend.emit('agent_delta', <String, Object?>{'text': 'Before asking.'});
    backend.emit('agent_ask', <String, Object?>{'ask': _ask});

    ChatMessage reply = controller.messages.last;
    expect(reply.content, 'Before asking.');
    expect(reply.ask!.questions.single.options.first.label, 'Red');
    expect(controller.isAsking, isTrue);

    await controller.sendUserText('Green');
    expect(backend.answers, <Object?>['ask-1 Green']);
    expect(controller.isAsking, isFalse);
    expect(controller.messages, hasLength(2));

    // Another device was faster: the text becomes a follow-up instead.
    backend.emit('agent_ask', <String, Object?>{'ask': _ask});
    backend.fail = BackendException('closed', code: 'ASK_CLOSED');
    await controller.sendUserText('Too late');
    expect(controller.isAsking, isFalse);
    expect(controller.isQueued(controller.messages.last), isTrue);

    // Any other failure keeps the card open and the text.
    backend.emit('agent_ask', <String, Object?>{'ask': _ask});
    backend.fail = BackendException('offline', code: 'NETWORK_ERROR');
    await controller.sendUserText('Keep me');
    expect(controller.isAsking, isTrue);
    expect(controller.messages.last.content, 'Keep me');
    expect(controller.isQueued(controller.messages.last), isTrue);
    reply = controller.messages[1];
    expect(reply.ask, isNotNull);
  });

  test('a follow-up joins the running turn or keeps its place in the queue',
      () async {
    final _Backend backend = _Backend();
    final BotChatController controller = await openWithTurn(backend);
    await controller.sendUserText('one');
    await controller.sendUserText('two');
    expect(controller.canSteer, isTrue);

    backend.fail = BackendException('ending', code: 'NOT_STEERABLE');
    await expectLater(
      controller.steerQueued(controller.messages.last),
      throwsA(isA<BackendException>()),
    );
    expect(controller.isQueued(controller.messages.last), isTrue);

    backend.fail = null;
    await controller.steerQueued(controller.messages[2]);
    expect(backend.steered, <String>['${backend.requestId} one']);
    expect(
      controller.messages.map((ChatMessage m) => m.content),
      <String>['hello', '', 'two'],
    );
  });

  test(
      'Codex Send now targets the live request once and never starts another turn',
      () async {
    final _Backend backend = _Backend();
    final BotChatController controller =
        await openWithTurn(backend, agent: 'codex');
    final String requestId = backend.requestId!;
    await controller.sendUserText('Only edit tests');
    final ChatMessage queued = controller.messages.last;
    expect(controller.isQueued(queued), isTrue);
    expect(controller.canSteer, isTrue);
    await Future.wait(<Future<void>>[
      controller.steerQueued(queued),
      controller.steerQueued(queued),
    ]);
    expect(backend.steered, <String>['$requestId Only edit tests']);
    expect(controller.messages, hasLength(2));
    expect(controller.isThinking, isTrue);
    backend.reply.complete(
      ChatReply(
        requestId: requestId,
        agentKey: 'codex',
        agentLabel: 'Codex',
        content: 'Done',
      ),
    );
    await pumpEventQueue();
    expect(backend.requestId, requestId);
    expect(controller.canSteer, isFalse);
  });

  test('a failed Codex steer goes back to the editor and never auto-sends',
      () async {
    final _Backend backend = _Backend();
    final BotChatController controller =
        await openWithTurn(backend, agent: 'codex');
    final String requestId = backend.requestId!;
    for (final String code in <String>['NOT_STEERABLE', 'NETWORK_TIMEOUT']) {
      await controller.sendUserText('Do not commit');
      backend.fail = BackendException('refused', code: code);
      await expectLater(
        controller.steerQueued(controller.messages.last),
        throwsA(isA<BackendException>()),
      );
      expect(controller.messages, hasLength(2));
    }
    backend.reply.complete(
      ChatReply(
        requestId: requestId,
        agentKey: 'codex',
        agentLabel: 'Codex',
        content: 'Done',
      ),
    );
    await pumpEventQueue();
    expect(backend.requestId, requestId);
  });

  test('a turn that fails keeps what the agent wrote', () async {
    final _Backend backend = _Backend();
    final BotChatController controller = await openWithTurn(backend);
    backend.emit('agent_delta', <String, Object?>{'text': 'Half an answer'});
    backend.history = null;
    backend.reply.completeError(BackendException('overloaded'));
    await pumpEventQueue();

    final ChatMessage reply = controller.messages.last;
    expect(reply.content, 'Half an answer');
    expect(controller.isFailed(reply), isTrue);
    expect(controller.errorDetailFor(reply), 'overloaded');
    expect(controller.isRetryable(controller.messages.first), isFalse);
  });

  test('a question in another session or behind a hidden app is announced',
      () async {
    final _Backend backend = _Backend();
    final BotChatController controller = await open(backend);
    // Without system notifications a notice shows in the conversation, until
    // the next history refresh.
    final Set<String> notices = <String>{};
    controller.addListener(
      () => notices.addAll(
        controller.messages
            .where(controller.isSystemMessage)
            .map((ChatMessage m) => m.content),
      ),
    );

    backend.emitShared('agent_ask', 'side', <String, Object?>{'ask': null});
    backend.emitShared('agent_ask', 'main', <String, Object?>{'ask': _ask});
    await pumpEventQueue();
    expect(notices, isEmpty);
    backend.emitShared('agent_ask', 'side', <String, Object?>{'ask': _ask});
    await pumpEventQueue();
    expect(notices, <String>{'Claude Code · Side needs your answer.'});

    controller.appHidden = true;
    backend.emitShared('agent_ask', 'main', <String, Object?>{'ask': _ask});
    await pumpEventQueue();
    expect(notices.last, 'Claude Code · Main needs your answer.');
  });

  test('history carries the open question and the background tasks', () async {
    final _Backend backend = _Backend()
      ..history = ChatHistory.fromJson(<String, Object?>{
        'messages': <Object?>[
          <String, Object?>{
            'id': 'a1',
            'role': 'assistant',
            'content': '',
            'metadata': <String, Object?>{
              'requestId': 'claude.1',
              'streaming': true,
              'ask': _ask,
            },
          },
        ],
        'tasks': <Object?>[
          <String, Object?>{'id': 't1', 'description': 'npm test'},
        ],
      });
    final BotChatController controller = await open(backend);
    expect(controller.isAsking, isTrue);
    expect(controller.tasks.single.description, 'npm test');

    backend.history = const ChatHistory(messages: <ChatMessage>[]);
    await controller.stopTask(controller.tasks.single);
    expect(backend.stopped, <String>['t1']);
    expect(controller.tasks, isEmpty);
  });

  Future<List<Object?>> pumpCard(
    WidgetTester tester,
    Map<String, Object?> ask,
  ) async {
    final List<Object?> sent = <Object?>[];
    final AppSettingsController settings = AppSettingsController();
    addTearDown(settings.dispose);
    await tester.pumpWidget(
      AppScope(
        controller: settings,
        child: MaterialApp(
          home: Scaffold(
            body: AskCard(
              ask: AgentAsk.fromJson(ask),
              onAnswer: (List<List<String>> choices) async => sent.add(choices),
            ),
          ),
        ),
      ),
    );
    return sent;
  }

  testWidgets('a single choice is sent as it is tapped', (
    WidgetTester tester,
  ) async {
    final List<Object?> sent = await pumpCard(tester, _ask);
    expect(find.text('Which color?'), findsOneWidget);
    expect(find.text('Send'), findsNothing);
    await tester.tap(find.text('Blue'));
    await tester.pump();
    expect(sent, <Object?>[
      <List<String>>[
        <String>['Blue'],
      ],
    ]);
  });

  testWidgets('several choices are sent together once each has a pick', (
    WidgetTester tester,
  ) async {
    final List<Object?> sent = await pumpCard(tester, <String, Object?>{
      'id': 'ask-2',
      'kind': 'question',
      'questions': <Object?>[
        ...(_ask['questions']! as List<Object?>),
        <String, Object?>{
          'question': 'Which sizes?',
          'multiSelect': true,
          'options': <Object?>[
            for (final String size in <String>['S', 'M', 'L'])
              <String, Object?>{'label': size},
          ],
        },
      ],
    });
    for (final String label in <String>['Red', 'Blue', 'L', 'M', 'S', 'S']) {
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).enabled,
        <String>['M', 'S'].contains(label),
      );
      await tester.tap(find.text(label));
      await tester.pump();
    }
    await tester.tap(find.text('Send'));
    await tester.pump();
    expect(sent, <Object?>[
      <List<String>>[
        <String>['Blue'],
        <String>['M', 'L'],
      ],
    ]);
  });
}

final MachineCredential _machine = MachineCredential(
  id: 'machine-1',
  name: 'Local test',
  baseUrl: 'http://127.0.0.1:8787',
  token: 'token',
  createdAt: DateTime.utc(2026).toIso8601String(),
);

class _Backend extends BackendClient {
  final StreamController<BackendEvent> _shared =
      StreamController<BackendEvent>.broadcast();
  final Completer<ChatReply> reply = Completer<ChatReply>();
  final List<Object?> answers = <Object?>[];
  final List<String> steered = <String>[];
  final List<String> stopped = <String>[];

  /// Thrown by the next answers and steering calls.
  BackendException? fail;

  String? space;

  @override
  Future<CodexSpaces> codexSpaces() async => CodexSpaces.fromJson(
        space == null
            ? null
            : <String, Object?>{
                'activeId': space,
                'spaces': <Map<String, Object?>>[
                  <String, Object?>{
                    'id': 'personal',
                    'kind': 'personal',
                    'number': 1,
                  },
                  <String, Object?>{
                    'id': 'work',
                    'kind': 'workspace',
                    'number': 2,
                  },
                ],
              },
      );

  @override
  Future<CodexSpaces> switchCodexSpace(String fromId, String id) async {
    expect(space, fromId);
    if (fail != null) throw fail!;
    space = id;
    return codexSpaces();
  }

  /// Null fails the fetch.
  ChatHistory? history = const ChatHistory(messages: <ChatMessage>[]);
  String? requestId;
  void Function(BackendEvent)? _onEvent;

  /// An event on the stream of the turn this client started.
  void emit(String type, Map<String, Object?> data) => _onEvent!(
        BackendEvent(
          type: type,
          data: <String, Object?>{'requestId': requestId, ...data},
        ),
      );

  void emitShared(String type, String session, Map<String, Object?> data) =>
      _shared.add(
        BackendEvent(
          type: type,
          data: <String, Object?>{
            'requestId': 'claude.other',
            'agent': <String, Object?>{'key': 'claude', 'label': 'Claude Code'},
            'session': <String, Object?>{
              'id': session,
              'name': session == 'main' ? 'Main' : 'Side',
            },
            ...data,
          },
        ),
      );

  @override
  Stream<BackendEvent> streamEvents() => _shared.stream;

  @override
  Future<void> close() async => _shared.close();

  @override
  Future<WorkdirInfo> workdir() async => const WorkdirInfo(dir: '/test');

  @override
  Future<Map<String, bool?>> fetchAuthStatus({
    bool verifyCredentials = false,
  }) async =>
      const <String, bool?>{};

  @override
  Future<AgentSessionList> fetchSessions(String agentKey) async =>
      AgentSessionList(
        agentKey: agentKey,
        workdir: '/test',
        activeSessionId: 'main',
        sessions: <AgentSession>[
          AgentSession(
            id: 'main',
            name: 'Main',
            createdAt: DateTime.utc(2026),
            updatedAt: DateTime.utc(2026),
          ),
        ],
      );

  @override
  Future<ChatHistory> fetchHistory(
    String agentKey, {
    required String sessionId,
    int? tail,
  }) async =>
      space == null
          ? history ?? (throw BackendException('offline'))
          : ChatHistory(messages: <ChatMessage>[ChatMessage.user(space!)]);

  @override
  Future<ChatReply> sendMessage({
    required String agentKey,
    required String sessionId,
    required String prompt,
    required String requestId,
    ChatStreamHandle? streamHandle,
    void Function()? onStreamStarted,
    void Function(BackendEvent)? onEvent,
  }) {
    this.requestId = requestId;
    _onEvent = onEvent;
    onStreamStarted?.call();
    return reply.future;
  }

  @override
  Future<void> answerAsk({
    required String requestId,
    required String askId,
    List<List<String>>? choices,
    String? text,
  }) async {
    if (fail != null) throw fail!;
    answers.add('$askId ${text ?? choices}');
  }

  @override
  Future<void> steerMessage(String requestId, String prompt) async {
    if (fail != null) throw fail!;
    steered.add('$requestId $prompt');
  }

  @override
  Future<void> stopTask({
    required String agentKey,
    required String sessionId,
    required String taskId,
  }) async =>
      stopped.add(taskId);
}
