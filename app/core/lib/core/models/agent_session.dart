class AgentSession {
  const AgentSession({
    required this.id,
    required this.name,
    required this.createdAt,
    required this.updatedAt,
  });

  factory AgentSession.fromJson(Map<String, Object?> json) {
    final DateTime now = DateTime.now();
    return AgentSession(
      id: json['id'] as String? ?? defaultId,
      name: json['name'] as String? ?? 'Main',
      createdAt: DateTime.tryParse(json['createdAt'] as String? ?? '') ?? now,
      updatedAt: DateTime.tryParse(json['updatedAt'] as String? ?? '') ?? now,
    );
  }

  factory AgentSession.fallback() {
    final DateTime now = DateTime.now();
    return AgentSession(
      id: defaultId,
      name: 'Main',
      createdAt: now,
      updatedAt: now,
    );
  }

  static const String defaultId = 'default';

  final String id;
  final String name;
  final DateTime createdAt;
  final DateTime updatedAt;

  bool get isDefault => id == defaultId;

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'name': name,
      'createdAt': createdAt.toIso8601String(),
      'updatedAt': updatedAt.toIso8601String(),
    };
  }
}

class AgentSessionList {
  const AgentSessionList({
    required this.agentKey,
    required this.workdir,
    required this.activeSessionId,
    required this.sessions,
  });

  factory AgentSessionList.fromJson(Map<String, Object?> json) {
    final Map<String, Object?> agent =
        (json['agent'] as Map?)?.cast<String, Object?>() ??
            const <String, Object?>{};
    final List<Object?> rawSessions = json['sessions'] is List
        ? (json['sessions'] as List).cast<Object?>()
        : const <Object?>[];
    final List<AgentSession> sessions = rawSessions
        .whereType<Map>()
        .map((Map item) => AgentSession.fromJson(item.cast<String, Object?>()))
        .toList(growable: false);
    final String activeSessionId = json['activeSessionId'] as String? ??
        (sessions.isNotEmpty ? sessions.first.id : AgentSession.defaultId);
    return AgentSessionList(
      agentKey: agent['key'] as String? ?? '',
      workdir: json['workdir'] as String? ?? '',
      activeSessionId: activeSessionId,
      sessions:
          sessions.isEmpty ? <AgentSession>[AgentSession.fallback()] : sessions,
    );
  }

  final String agentKey;
  final String workdir;
  final String activeSessionId;
  final List<AgentSession> sessions;

  AgentSession get activeSession {
    for (final AgentSession session in sessions) {
      if (session.id == activeSessionId) return session;
    }
    return sessions.isNotEmpty ? sessions.first : AgentSession.fallback();
  }
}

class CodexSpace {
  const CodexSpace({
    required this.id,
    required this.number,
    required this.personal,
    required this.disabled,
  });

  final String id;
  final int number;
  final bool personal;
  final bool disabled;
}

class CodexSpaces {
  const CodexSpaces({this.activeId, this.spaces = const <CodexSpace>[]});

  factory CodexSpaces.fromJson(Object? data) {
    if (data is! Map || data['spaces'] is! List) return const CodexSpaces();
    return CodexSpaces(
      activeId: data['activeId'] as String?,
      spaces: <CodexSpace>[
        for (final Map item in (data['spaces'] as List).whereType<Map>())
          if (item['id'] is String && item['number'] is int)
            CodexSpace(
              id: item['id'] as String,
              number: item['number'] as int,
              personal: item['kind'] == 'personal',
              disabled: item['disabled'] == true,
            ),
      ],
    );
  }

  final String? activeId;
  final List<CodexSpace> spaces;
  CodexSpace? get active => spaces.where((s) => s.id == activeId).firstOrNull;
}
