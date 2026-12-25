import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:relay_core/core/backend/backend_client.dart';
import 'package:relay_core/core/i18n/app_strings.dart';
import 'package:relay_core/core/models/agent_options.dart';
import 'package:relay_core/core/settings/app_settings_controller.dart';
import 'package:relay_core/features/chat/chat_input_bar.dart';

void main() {
  testWidgets('typing a slash lists the matching commands to pick from',
      variant: TargetPlatformVariant.only(TargetPlatform.linux), (
    WidgetTester tester,
  ) async {
    final AppSettingsController settings = AppSettingsController();
    addTearDown(settings.dispose);
    final TextEditingController text = TextEditingController();
    addTearDown(text.dispose);
    final FocusNode focus = FocusNode();
    addTearDown(focus.dispose);
    final _CommandsBackend backend = _CommandsBackend();
    await tester.pumpWidget(
      AppScope(
        controller: settings,
        child: MaterialApp(
          home: Scaffold(
            body: ChatInputBar(
              controller: text,
              focusNode: focus,
              backend: backend,
              agentKey: 'claude',
              sessionId: 'main',
              isThinking: false,
              isCancelling: false,
              onSend: () {},
              onCancel: () {},
              onClear: () {},
              onCompress: () {},
              onExportMarkdown: () {},
            ),
          ),
        ),
      ),
    );
    List<String?> menu() => tester
        .widgetList<ListTile>(find.byType(ListTile))
        .map((ListTile tile) => (tile.title! as Text).data)
        .toList();

    await tester.enterText(find.byType(TextField), 'and/re');
    await tester.pump();
    expect(backend.fetches, 0);

    await tester.enterText(find.byType(TextField), '/');
    await tester.pump();
    expect(menu(), hasLength(4));
    await tester.enterText(find.byType(TextField), '/RE');
    await tester.pump();
    // By name first, then by description.
    expect(menu(), <String>['/review [pr]', '/code-review', '/pr']);
    expect(backend.fetches, 1);

    await tester.tap(find.text('/code-review'));
    await tester.pump();
    expect(text.text, '/code-review ');
    expect(focus.hasFocus, isTrue);
    expect(menu(), isEmpty);

    await tester.enterText(find.byType(TextField), '/re');
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.pump();
    expect(text.text, '/review ');
  });
}

class _CommandsBackend extends BackendClient {
  int fetches = 0;

  @override
  Future<List<AgentCommand>> fetchAgentCommands(String agentKey) async {
    fetches += 1;
    return const <AgentCommand>[
      (name: 'pr', description: 'Open a pull request', argumentHint: ''),
      (name: 'code-review', description: 'Look for bugs', argumentHint: ''),
      (name: 'loop', description: 'Run on an interval', argumentHint: ''),
      (name: 'review', description: 'Look at a change', argumentHint: '[pr]'),
    ];
  }
}
