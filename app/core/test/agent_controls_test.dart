import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:relay_core/core/backend/backend_client.dart';
import 'package:relay_core/core/i18n/app_strings.dart';
import 'package:relay_core/core/models/agent_options.dart';
import 'package:relay_core/core/settings/app_settings_controller.dart';
import 'package:relay_core/features/chat/agent_controls.dart';

void main() {
  // The catalog cache outlives a widget on purpose, so each test starts from a
  // cold one instead of inheriting the previous test's fetch.
  setUp(clearAgentOptionsCache);

  Future<void> pumpControls(
    WidgetTester tester,
    _OptionsBackendClient backend, {
    String? sessionId,
    bool settle = true,
  }) async {
    final AppSettingsController settings = AppSettingsController();
    addTearDown(settings.dispose);
    addTearDown(backend.close);
    await tester.pumpWidget(
      AppScope(
        controller: settings,
        child: MaterialApp(
          home: Scaffold(
            body: AgentControlsButtons(
              backend: backend,
              agentKey: 'codex',
              sessionId: sessionId,
            ),
          ),
        ),
      ),
    );
    if (settle) await tester.pumpAndSettle();
  }

  testWidgets('effort page filters choices by the selected model', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient();
    await pumpControls(tester, backend);

    await tester.tap(find.text('Effort'));
    await tester.pumpAndSettle();

    expect(find.text('Extra high'), findsOneWidget);
    expect(find.text('Medium'), findsNothing);
    expect(find.byIcon(Icons.radio_button_checked_rounded), findsOneWidget);
  });

  testWidgets('CLI update from the drawer refreshes catalog and settings', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient();
    await pumpControls(tester, backend);

    await tester.tap(find.text('Update CLI'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Version 1.0.0'), findsOneWidget);
    await tester.tap(find.text('Update CLI').last);
    await tester.pumpAndSettle();
    expect(find.text('Updated: 1.0.0 → 2.0.0'), findsOneWidget);

    await tester.tap(find.text('Effort'));
    await tester.pumpAndSettle();
    expect(find.text('Max'), findsOneWidget);
    expect(find.text('Extra high'), findsNothing);
    expect(find.byIcon(Icons.radio_button_checked_rounded), findsOneWidget);
    expect(backend.optionsFetches, 2);
    expect(backend.settingsFetches, 2);
  });

  testWidgets('failed CLI update is reported as a failure', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient(
      updateSucceeds: false,
    );
    await pumpControls(tester, backend);

    await tester.tap(find.text('Update CLI'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Update CLI').last);
    await tester.pumpAndSettle();

    expect(find.textContaining('Update failed: denied'), findsOneWidget);
    expect(find.text('Already up to date'), findsNothing);
    expect(backend.optionsFetches, 1);
    expect(backend.settingsFetches, 1);
  });

  testWidgets('returning from an option page adopts the saved selection', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient();
    await pumpControls(tester, backend);

    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('GPT Lite'));
    await tester.pumpAndSettle();

    // The page already returned the saved settings, so the controls take them
    // as-is instead of refetching the catalog and the settings again.
    expect(backend.settingUpdates, 1);
    expect(backend.optionsFetches, 1);
    expect(backend.settingsFetches, 1);

    // Reopening shows the new selection, which is what the refetch was for.
    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    final ListTile lite = tester.widget<ListTile>(
      find.widgetWithText(ListTile, 'GPT Lite'),
    );
    expect((lite.leading! as Icon).icon, Icons.radio_button_checked_rounded);
  });

  testWidgets('grouped models live on a second page opened from the bottom', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient();
    await pumpControls(tester, backend);

    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    expect(find.text('GPT Lite'), findsOneWidget);
    expect(find.text('GPT Old'), findsNothing);

    await tester.tap(find.text('Legacy models (1)'));
    await tester.pumpAndSettle();
    expect(find.text('GPT Lite'), findsNothing);
    await tester.tap(find.text('GPT Old'));
    await tester.pumpAndSettle();

    // Choosing on the second page saves and closes both pages.
    expect(backend.lastUpdatedGroup, 'model');
    expect(backend.lastUpdatedOption, 'gpt-old');
    expect(find.text('Legacy models (1)'), findsNothing);

    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    expect(find.text('Current: GPT Old'), findsOneWidget);
  });

  testWidgets('a cached catalog renders the controls without a spinner', (
    WidgetTester tester,
  ) async {
    await pumpControls(tester, _OptionsBackendClient());
    // Unmount, then mount again: what happens every time the composer's action
    // panel closes and reopens.
    await tester.pumpWidget(const SizedBox.shrink());
    await pumpControls(tester, _OptionsBackendClient(), settle: false);

    // First frame, before the refresh lands: buttons already at final size.
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(find.text('Model'), findsOneWidget);
    await tester.pumpAndSettle();
  });

  testWidgets('switching session reloads and saves that session\'s settings', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient();
    await pumpControls(tester, backend, sessionId: 'a');
    await pumpControls(tester, backend, sessionId: 'b');

    expect(backend.settingsFetches, 2);
    expect(backend.lastSessionId, 'b');

    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('GPT Lite'));
    await tester.pumpAndSettle();

    expect(backend.lastUpdatedGroup, 'model');
    expect(backend.lastSessionId, 'b');
  });

  testWidgets('an open Codex page cannot save to a newly selected workspace', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient(speeds: true);
    await pumpControls(tester, backend);
    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    clearAgentOptionsCache();
    await tester.tap(find.text('Ultrafast'));
    await tester.pumpAndSettle();
    expect(backend.lastUpdatedGroup, isNull);
    expect(find.text('Ultrafast'), findsNothing);
  });

  testWidgets('Codex speeds follow the model and save to the active session', (
    WidgetTester tester,
  ) async {
    tester.view.physicalSize = const Size(360, 640);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final _OptionsBackendClient backend = _OptionsBackendClient(speeds: true)
      ..fast = true;
    await pumpControls(tester, backend, sessionId: 'second');
    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    Set<String> selected() => tester
        .widget<SegmentedButton<String>>(find.byType(SegmentedButton<String>))
        .selected;
    expect(selected(), {'on'});
    expect(find.byType(Switch), findsNothing);
    await tester.tap(find.text('Ultrafast'));
    await tester.pumpAndSettle();
    expect(backend.lastUpdatedGroup, 'fast');
    expect(backend.lastUpdatedOption, 'ultrafast');
    expect(backend.lastSessionId, 'second');
    expect(selected(), {'ultrafast'});

    await tester.pageBack();
    await tester.pumpAndSettle();
    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    expect(selected(), {'ultrafast'});
    await tester.tap(find.text('Standard'));
    await tester.pumpAndSettle();
    expect(backend.lastUpdatedOption, 'off');
    await tester.tap(find.text('GPT Lite'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    expect(find.text('Ultrafast'), findsNothing);
    expect(find.text('Fast'), findsNothing);
    expect(find.text('Standard'), findsOneWidget);
    expect(find.text('This model has no Fast mode'), findsOneWidget);
  });

  testWidgets('fast switch updates the Codex fast setting on an old backend', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend = _OptionsBackendClient();
    await pumpControls(tester, backend);

    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();

    expect(find.text('Fast mode'), findsOneWidget);
    expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);
    await tester.tap(find.byType(Switch));
    await tester.pumpAndSettle();

    expect(backend.lastUpdatedGroup, 'fast');
    expect(backend.lastUpdatedOption, 'on');
    expect(tester.widget<Switch>(find.byType(Switch)).value, isTrue);
  });

  testWidgets('the Fast switch is off and says why where Fast cannot run', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend =
        _OptionsBackendClient(noFast: 'extra_usage_disabled')..fast = true;
    await pumpControls(tester, backend);

    await tester.tap(find.text('Model'));
    await tester.pumpAndSettle();
    final Switch fast = tester.widget<Switch>(find.byType(Switch));
    expect(fast.value, isFalse);
    expect(fast.onChanged, isNull);
    expect(
      find.text('Needs extra usage turned on for the Claude account'),
      findsOneWidget,
    );
  });

  testWidgets('Ultracode is a switch on the effort page that keeps the level', (
    WidgetTester tester,
  ) async {
    final _OptionsBackendClient backend =
        _OptionsBackendClient(supportsUltracode: true);
    await pumpControls(tester, backend);

    await tester.tap(find.text('Effort'));
    await tester.pumpAndSettle();
    expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);
    await tester.tap(find.byType(Switch));
    await tester.pumpAndSettle();

    expect(backend.lastUpdatedGroup, 'ultracode');
    expect(backend.lastUpdatedOption, 'on');
    expect(backend.settingUpdates, 1);
    expect(tester.widget<Switch>(find.byType(Switch)).value, isTrue);
    expect(find.byIcon(Icons.radio_button_checked_rounded), findsOneWidget);
  });

  testWidgets('a backend without Ultracode shows no switch for it', (
    WidgetTester tester,
  ) async {
    await pumpControls(tester, _OptionsBackendClient());

    await tester.tap(find.text('Effort'));
    await tester.pumpAndSettle();
    expect(find.byType(Switch), findsNothing);
  });
}

class _OptionsBackendClient extends BackendClient {
  _OptionsBackendClient({
    this.updateSucceeds = true,
    this.supportsUltracode = false,
    this.speeds = false,
    this.noFast,
  });

  final bool updateSucceeds;
  final bool supportsUltracode;
  final bool speeds;
  final String? noFast;
  bool updated = false;
  int optionsFetches = 0;
  int settingsFetches = 0;
  int settingUpdates = 0;
  String? lastUpdatedGroup;
  String? lastUpdatedOption;
  String? lastSessionId;
  bool fast = false;

  AgentOptionsCatalog get _catalog =>
      AgentOptionsCatalog.fromJson(<String, Object?>{
        'agent': 'codex',
        'supports': <String, Object?>{
          'model': true,
          'effort': true,
          'permission': false,
          'fast': true,
          if (supportsUltracode) 'ultracode': true,
        },
        'model': <Object?>[
          <String, Object?>{
            'id': 'gpt-new',
            'label': 'GPT New',
            'noFast': noFast,
          },
          <String, Object?>{'id': 'gpt-lite', 'label': 'GPT Lite'},
          <String, Object?>{
            'id': 'gpt-old',
            'label': 'GPT Old',
            'group': 'legacy',
          },
        ],
        if (speeds)
          'speedByModel': <String, Object?>{
            'gpt-new': <Object?>[
              <String, String>{'id': 'off', 'label': 'Standard'},
              <String, String>{'id': 'on', 'label': 'Fast'},
              <String, String>{'id': 'ultrafast', 'label': 'Ultrafast'},
            ],
            'gpt-lite': <Object?>[
              <String, String>{'id': 'off', 'label': 'Standard'},
            ],
          },
        'effort': <Object?>[
          <String, Object?>{'id': 'medium', 'label': 'Medium'},
        ],
        'effortByModel': <String, Object?>{
          'gpt-new': <Object?>[
            <String, Object?>{
              'id': updated ? 'max' : 'xhigh',
              'label': updated ? 'Max' : 'Extra high',
            },
          ],
          'gpt-lite': <Object?>[
            <String, Object?>{'id': 'low', 'label': 'Low'},
          ],
        },
        'defaults': <String, Object?>{
          'model': 'gpt-new',
          'effort': 'medium',
        },
        'defaultEffortByModel': <String, Object?>{
          'gpt-new': updated ? 'max' : 'xhigh',
          'gpt-lite': 'low',
        },
      });

  AgentSettings get _settings => AgentSettings(<String, String>{
        'model': 'gpt-new',
        'effort': updated ? 'max' : 'xhigh',
        'fast': fast ? 'on' : 'off',
      });

  @override
  Future<AgentOptionsCatalog> fetchAgentOptions(String agentKey) async {
    optionsFetches += 1;
    return _catalog;
  }

  @override
  Future<AgentSettings> fetchAgentSettings(
    String agentKey, {
    String? sessionId,
  }) async {
    settingsFetches += 1;
    lastSessionId = sessionId;
    return _settings;
  }

  @override
  Future<String> fetchAgentVersion(String agentKey) async {
    return updated ? '2.0.0' : '1.0.0';
  }

  @override
  Future<AgentSettings> updateAgentSetting(
    String agentKey,
    String group,
    String optionId, {
    String? sessionId,
  }) async {
    settingUpdates += 1;
    lastSessionId = sessionId;
    lastUpdatedGroup = group;
    lastUpdatedOption = optionId;
    if (group == 'fast') fast = optionId == 'on';
    return _settings.copyWith(group, optionId);
  }

  @override
  Future<AgentUpdateResult> updateAgentCli(String agentKey) async {
    if (!updateSucceeds) {
      return const AgentUpdateResult(
        ok: false,
        before: '1.0.0',
        after: '1.0.0',
        changed: false,
        timedOut: false,
        output: 'denied',
      );
    }
    updated = true;
    return const AgentUpdateResult(
      ok: true,
      before: '1.0.0',
      after: '2.0.0',
      changed: true,
      timedOut: false,
      output: '',
    );
  }

  @override
  Future<void> close() async {}
}
