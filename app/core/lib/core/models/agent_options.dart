// Client models for the per-agent Model / Effort / Permission / Fast / Ultracode
// controls exposed in the chat composer's "+" drawer. Mirrors the backend `/api/agent-options`
// catalog and `/api/agent-settings` selection (server/lib/agent-options.js).

/// One selectable value within a control group (a model, an effort level, or a
/// permission tier).
class AgentOption {
  const AgentOption({
    required this.id,
    required this.label,
    this.description,
    this.group,
    this.noFast,
  });

  final String id;
  final String label;
  final String? description;

  /// A model listed on a second page instead of the first: `paid` (Cursor
  /// models outside the plan) or `legacy` (replaced Claude/Codex models).
  final String? group;

  /// Why this model cannot run in Fast mode here: `model` when it has none,
  /// otherwise the account's reason. Null when it can.
  final String? noFast;

  factory AgentOption.fromJson(Map<String, Object?> json) {
    return AgentOption(
      id: (json['id'] as String?)?.trim() ?? '',
      label: (json['label'] as String?)?.trim() ?? '',
      description: (json['description'] as String?)?.trim().isNotEmpty == true
          ? (json['description'] as String).trim()
          : null,
      group: (json['group'] as String?)?.trim().isNotEmpty == true
          ? (json['group'] as String).trim()
          : null,
      noFast: json['noFast'] as String?,
    );
  }
}

/// A slash command the agent takes in the current work directory.
typedef AgentCommand = ({String name, String description, String argumentHint});

/// The commands for what was typed after the slash: names that start with it,
/// then names and then descriptions that contain it.
List<AgentCommand> matchCommands(List<AgentCommand> commands, String typed) {
  final String wanted = typed.toLowerCase();
  int rank(AgentCommand command) {
    final String name = command.name.toLowerCase();
    if (name.startsWith(wanted)) return 0;
    if (name.contains(wanted)) return 1;
    return command.description.toLowerCase().contains(wanted) ? 2 : 3;
  }

  return <AgentCommand>[
    for (int level = 0; level < 3; level++)
      ...commands.where((AgentCommand command) => rank(command) == level),
  ];
}

/// The selectable control groups. Older backends advertise Fast mode as a
/// switch. Codex can also list explicit speed choices for each model.
class AgentOptionsCatalog {
  const AgentOptionsCatalog({
    required this.agent,
    required this.supports,
    required this.model,
    required this.effort,
    required this.effortByModel,
    this.speedByModel = const <String, List<AgentOption>>{},
    required this.permission,
    required this.defaults,
    required this.defaultEffortByModel,
  });

  final String agent;

  /// Whether the agent supports each group at all.
  final Map<String, bool> supports;

  final List<AgentOption> model;
  final List<AgentOption> effort;

  /// Model-specific effort choices. When a selected model has an entry here,
  /// that list replaces the agent-wide [effort] fallback, including when the
  /// model explicitly supports no effort choices.
  final Map<String, List<AgentOption>> effortByModel;

  /// Codex keeps the legacy fast setting ids off/on for Standard/Fast.
  final Map<String, List<AgentOption>> speedByModel;

  final List<AgentOption> permission;

  /// Default selection ids per group.
  final Map<String, String> defaults;

  /// Model-specific effort defaults, keyed by model id.
  final Map<String, String> defaultEffortByModel;

  bool supportsGroup(String group) {
    if (group == 'effort' &&
        effortByModel.values.any((list) => list.isNotEmpty)) {
      return true;
    }
    return supports[group] == true;
  }

  List<AgentOption> optionsFor(String group, {String? modelId}) {
    switch (group) {
      case 'model':
        return model;
      case 'effort':
        if (modelId != null && effortByModel.containsKey(modelId)) {
          return effortByModel[modelId]!;
        }
        return effort;
      case 'permission':
        return permission;
      default:
        return const <AgentOption>[];
    }
  }

  String? defaultFor(String group, {String? modelId}) {
    if (group == 'effort' && modelId != null) {
      return defaultEffortByModel[modelId] ?? defaults[group];
    }
    return defaults[group];
  }

  /// Keeps [selected] when it is valid for the current model, otherwise falls
  /// back to a valid catalog default and then the first available choice.
  String? resolveSelection(
    String group,
    String? selected, {
    String? modelId,
  }) {
    final List<AgentOption> options = optionsFor(group, modelId: modelId);
    if (selected != null &&
        options.any((AgentOption option) => option.id == selected)) {
      return selected;
    }
    final String? fallback = defaultFor(group, modelId: modelId);
    if (fallback != null &&
        options.any((AgentOption option) => option.id == fallback)) {
      return fallback;
    }
    return options.isEmpty ? null : options.first.id;
  }

  static List<AgentOption> _parseList(Object? raw) {
    if (raw is! List) return const <AgentOption>[];
    return raw
        .whereType<Map>()
        .map((Map item) => AgentOption.fromJson(item.cast<String, Object?>()))
        .where((AgentOption option) => option.id.isNotEmpty)
        .toList(growable: false);
  }

  static Map<String, List<AgentOption>> _parseOptionMap(Object? raw) {
    final Map<String, List<AgentOption>> result = <String, List<AgentOption>>{};
    if (raw is! Map) return result;
    raw.forEach((Object? key, Object? value) {
      final String modelId = key.toString().trim();
      if (modelId.isEmpty || value is! List) return;
      result[modelId] = _parseList(value);
    });
    return result;
  }

  static Map<String, String> _parseStringMap(Object? raw) {
    final Map<String, String> result = <String, String>{};
    if (raw is! Map) return result;
    raw.forEach((Object? key, Object? value) {
      final String mapKey = key.toString().trim();
      if (mapKey.isEmpty || value is! String) return;
      final String mapValue = value.trim();
      if (mapValue.isNotEmpty) result[mapKey] = mapValue;
    });
    return result;
  }

  factory AgentOptionsCatalog.fromJson(Map<String, Object?> json) {
    final Map<String, bool> supports = <String, bool>{};
    final Object? rawSupports = json['supports'];
    if (rawSupports is Map) {
      rawSupports.forEach((Object? key, Object? value) {
        supports[key.toString()] = value == true;
      });
    }
    final Map<String, String> defaults = _parseStringMap(json['defaults']);
    return AgentOptionsCatalog(
      agent: (json['agent'] as String?)?.trim() ?? '',
      supports: supports,
      model: _parseList(json['model']),
      effort: _parseList(json['effort']),
      effortByModel: _parseOptionMap(json['effortByModel']),
      speedByModel: _parseOptionMap(json['speedByModel']),
      permission: _parseList(json['permission']),
      defaults: defaults,
      defaultEffortByModel: _parseStringMap(json['defaultEffortByModel']),
    );
  }
}

/// The current selection for a workdir+agent scope: group name -> option id.
class AgentSettings {
  const AgentSettings(this.values);

  final Map<String, String> values;

  String? operator [](String group) => values[group];

  AgentSettings copyWith(String group, String id) {
    final Map<String, String> next = Map<String, String>.from(values);
    next[group] = id;
    return AgentSettings(next);
  }

  factory AgentSettings.fromJson(Map<String, Object?> json) {
    final Map<String, String> values = <String, String>{};
    json.forEach((String key, Object? value) {
      if (value is String) values[key] = value;
    });
    return AgentSettings(values);
  }

  static const AgentSettings empty = AgentSettings(<String, String>{});
}

/// Result of a `POST /api/agent-update` (CLI self-update) call.
class AgentUpdateResult {
  const AgentUpdateResult({
    required this.ok,
    required this.before,
    required this.after,
    required this.changed,
    required this.timedOut,
    required this.output,
  });

  final bool ok;
  final String before;
  final String after;
  final bool changed;
  final bool timedOut;
  final String output;

  factory AgentUpdateResult.fromJson(Map<String, Object?> json) {
    return AgentUpdateResult(
      ok: json['ok'] == true,
      before: (json['before'] as String?)?.trim() ?? '',
      after: (json['after'] as String?)?.trim() ?? '',
      changed: json['changed'] == true,
      timedOut: json['timedOut'] == true,
      output: (json['output'] as String?)?.trim() ?? '',
    );
  }
}
