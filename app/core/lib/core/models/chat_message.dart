enum ChatRole { user, assistant, system }

int _lastMessageId = 0;

String _newMessageId() {
  // Windows can return the same clock tick for consecutive messages.
  final int now = DateTime.now().microsecondsSinceEpoch;
  _lastMessageId = now > _lastMessageId ? now : _lastMessageId + 1;
  return _lastMessageId.toString();
}

/// One assistant message within a single turn. A turn can produce several of
/// these — the agent's mid-task follow-up notes plus its final answer — and each
/// carries the time the backend received it so the UI can show a per-message
/// timestamp instead of collapsing everything into one block.
class MessageSegment {
  const MessageSegment({required this.text, this.createdAt});

  factory MessageSegment.fromJson(Map<String, Object?> json) {
    return MessageSegment(
      text: json['text'] as String? ?? '',
      createdAt: DateTime.tryParse(json['ts'] as String? ?? '')?.toLocal(),
    );
  }

  final String text;
  final DateTime? createdAt;
}

/// One question of an [AgentAsk] and what can be picked for it.
typedef AskQuestion = ({
  String text,
  bool multiSelect,
  List<({String label, String description})> options,
});

/// What an agent waits for before it goes on: its own questions, or the go-ahead
/// for its plan. A plan has one question without a text, and the permission
/// tiers to carry it out on as the choices.
class AgentAsk {
  const AgentAsk({
    required this.id,
    required this.isPlan,
    required this.questions,
  });

  factory AgentAsk.fromJson(Map<String, Object?> json) {
    List<Map<String, Object?>> maps(Object? raw) => raw is List
        ? raw
            .whereType<Map>()
            .map((Map item) => item.cast<String, Object?>())
            .toList(growable: false)
        : const <Map<String, Object?>>[];
    return AgentAsk(
      id: json['id'] as String? ?? '',
      isPlan: json['kind'] == 'plan',
      questions: <AskQuestion>[
        for (final Map<String, Object?> question in maps(json['questions']))
          (
            text: question['question'] as String? ?? '',
            multiSelect: question['multiSelect'] == true,
            options: <({String label, String description})>[
              for (final Map<String, Object?> option
                  in maps(question['options']))
                (
                  label: option['label'] as String? ?? '',
                  description: option['description'] as String? ?? '',
                ),
            ],
          ),
      ],
    );
  }

  final String id;
  final bool isPlan;
  final List<AskQuestion> questions;
}

class ChatMessage {
  const ChatMessage({
    required this.id,
    required this.role,
    required this.content,
    required this.createdAt,
    this.metadata = const <String, Object?>{},
  });

  factory ChatMessage.user(String content) {
    return ChatMessage(
      id: _newMessageId(),
      role: ChatRole.user,
      content: content,
      createdAt: DateTime.now(),
    );
  }

  factory ChatMessage.assistant(
    String content, {
    Map<String, Object?> metadata = const <String, Object?>{},
  }) {
    return ChatMessage(
      id: _newMessageId(),
      role: ChatRole.assistant,
      content: content,
      createdAt: DateTime.now(),
      metadata: metadata,
    );
  }

  factory ChatMessage.fromJson(Map<String, Object?> json) {
    return ChatMessage(
      id: json['id'] as String? ?? _newMessageId(),
      role: ChatRole.values.firstWhere(
        (ChatRole r) => r.name == (json['role'] as String? ?? ''),
        orElse: () => ChatRole.assistant,
      ),
      content: json['content'] as String? ?? '',
      createdAt: DateTime.tryParse(json['createdAt'] as String? ?? '') ??
          DateTime.now(),
      metadata: (json['metadata'] as Map?)?.cast<String, Object?>() ??
          const <String, Object?>{},
    );
  }

  final String id;
  final ChatRole role;
  final String content;
  final DateTime createdAt;
  final Map<String, Object?> metadata;

  bool get isUser => role == ChatRole.user;

  /// The per-message segments parsed from metadata, or an empty list when this
  /// message was not split into segments (rendered as a single block then).
  List<MessageSegment> get segments {
    final Object? raw = metadata['segments'];
    if (raw is! List) return const <MessageSegment>[];
    return raw
        .whereType<Map>()
        .map((Map e) => MessageSegment.fromJson(e.cast<String, Object?>()))
        // Older replies kept an empty segment for each message that only
        // called tools.
        .where((MessageSegment s) => s.text.trim().isNotEmpty)
        .toList(growable: false);
  }

  /// The question this reply waits on, until it is answered or the turn ends.
  AgentAsk? get ask {
    final Object? raw = metadata['ask'];
    if (raw is! Map || metadata['streaming'] != true) return null;
    return AgentAsk.fromJson(raw.cast<String, Object?>());
  }

  /// The context size the agent reported after this reply: tokens the
  /// conversation occupies and the model's window. Null when unreported.
  ({int used, int size})? get contextUsage {
    final Object? raw = metadata['context'];
    if (raw is! Map) return null;
    final Object? used = raw['used'];
    final Object? size = raw['size'];
    if (used is! num || size is! num || size <= 0) return null;
    return (used: used.toInt(), size: size.toInt());
  }

  ChatMessage copyWith({
    String? content,
    Map<String, Object?>? metadata,
  }) {
    return ChatMessage(
      id: id,
      role: role,
      content: content ?? this.content,
      createdAt: createdAt,
      metadata: metadata ?? this.metadata,
    );
  }

  Map<String, Object?> toJson() {
    return <String, Object?>{
      'id': id,
      'role': role.name,
      'content': content,
      'createdAt': createdAt.toIso8601String(),
      'metadata': metadata,
    };
  }
}
