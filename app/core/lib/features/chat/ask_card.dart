import 'package:flutter/material.dart';

import '../../core/i18n/app_strings.dart';
import '../../core/models/chat_message.dart';

/// The choices of a question the agent waits on. A single choice is sent as it
/// is tapped; anything else is picked first and sent together. An answer in the
/// user's own words goes through the composer.
class AskCard extends StatefulWidget {
  const AskCard({required this.ask, required this.onAnswer, super.key});

  final AgentAsk ask;

  /// Sends the picked labels of each question and reports its own errors. The
  /// card goes away with the answer, so it can be tapped again after a failure.
  final Future<void> Function(List<List<String>> choices) onAnswer;

  @override
  State<AskCard> createState() => _AskCardState();
}

class _AskCardState extends State<AskCard> {
  late final List<Set<String>> _picked = <Set<String>>[
    for (final AskQuestion _ in widget.ask.questions) <String>{},
  ];
  bool _sending = false;

  List<AskQuestion> get _questions => widget.ask.questions;
  bool get _sendsOnTap =>
      _questions.length == 1 && !_questions.single.multiSelect;

  void _pick(int index, String label) {
    final Set<String> picked = _picked[index];
    setState(() {
      if (!_questions[index].multiSelect) picked.clear();
      if (!picked.remove(label)) picked.add(label);
    });
    if (_sendsOnTap) _send();
  }

  Future<void> _send() async {
    setState(() => _sending = true);
    await widget.onAnswer(<List<String>>[
      for (int i = 0; i < _questions.length; i++)
        <String>[
          for (final (:String label, description: _) in _questions[i].options)
            if (_picked[i].contains(label)) label,
        ],
    ]);
    if (mounted) setState(() => _sending = false);
  }

  Widget _option(int index, ({String label, String description}) option) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final bool picked = _picked[index].contains(option.label);
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: ListTile(
        dense: true,
        enabled: !_sending,
        selected: picked,
        shape: RoundedRectangleBorder(
          side: BorderSide(color: picked ? colors.primary : colors.outline),
          borderRadius: BorderRadius.circular(8),
        ),
        contentPadding: const EdgeInsets.symmetric(horizontal: 12),
        leading: _sendsOnTap
            ? null
            : Icon(
                _questions[index].multiSelect
                    ? (picked
                        ? Icons.check_box_rounded
                        : Icons.check_box_outline_blank_rounded)
                    : (picked
                        ? Icons.radio_button_checked_rounded
                        : Icons.radio_button_unchecked_rounded),
              ),
        title: Text(option.label),
        subtitle: option.description.isEmpty ? null : Text(option.description),
        onTap: () => _pick(index, option.label),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final AppStrings l10n = context.l10n;
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (int i = 0; i < _questions.length; i++) ...<Widget>[
          if (i > 0) const SizedBox(height: 14),
          Text(
            widget.ask.isPlan ? l10n.askPlan : _questions[i].text,
            style: TextStyle(
              color: colors.onSurface,
              fontSize: 15,
              height: 1.45,
              fontWeight: FontWeight.w600,
            ),
          ),
          for (final ({String label, String description}) option
              in _questions[i].options)
            _option(i, option),
        ],
        const SizedBox(height: 8),
        Text(
          widget.ask.isPlan ? l10n.askPlanHint : l10n.askHint,
          style: TextStyle(color: colors.outline, fontSize: 12),
        ),
        if (!_sendsOnTap) ...<Widget>[
          const SizedBox(height: 8),
          FilledButton(
            onPressed: _sending || _picked.any((Set<String> set) => set.isEmpty)
                ? null
                : _send,
            child: Text(l10n.send),
          ),
        ],
      ],
    );
  }
}
