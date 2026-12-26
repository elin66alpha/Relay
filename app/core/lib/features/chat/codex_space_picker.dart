import 'package:flutter/material.dart';

import '../../core/backend/backend_client.dart';
import '../../core/i18n/app_strings.dart';
import '../../core/models/agent_session.dart';
import 'bot_chat_controller.dart';

class CodexSpacePicker extends StatelessWidget {
  const CodexSpacePicker({required this.chat, super.key});

  final BotChatController chat;

  Future<void> _open(BuildContext context) async {
    final AppStrings strings = context.l10n;
    final CodexSpaces spaces = chat.codexSpaces;
    final String? machine = chat.machine?.id;
    if (spaces.active == null) return;
    final String? id = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      useSafeArea: true,
      builder: (BuildContext context) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: <Widget>[
            ListTile(
              title: Text(
                strings.codexSpaces,
                style: Theme.of(context).textTheme.titleLarge,
              ),
              subtitle: Text(strings.codexSwitchHint),
            ),
            for (final CodexSpace space in spaces.spaces)
              ListTile(
                leading: Icon(
                  space.personal
                      ? Icons.person_outline
                      : Icons.business_outlined,
                ),
                title: Text(strings.codexSpace(space.personal, space.number)),
                selected: spaces.activeId == space.id,
                enabled: !space.disabled,
                subtitle: space.disabled ? Text(strings.codexSpaceLogin) : null,
                trailing: spaces.activeId == space.id
                    ? const Icon(Icons.check)
                    : null,
                onTap: () => Navigator.pop(context, space.id),
              ),
          ],
        ),
      ),
    );
    if (id == null ||
        id == spaces.activeId ||
        machine != chat.machine?.id ||
        !context.mounted) {
      return;
    }
    try {
      await chat.switchCodexSpace(spaces.activeId!, id);
    } catch (err) {
      if (!context.mounted) return;
      final String message =
          switch (err is BackendException ? err.code : null) {
        'CODEX_BUSY' => strings.codexSpaceBusy,
        'CODEX_SPACE_LOGIN' => strings.codexSpaceLogin,
        _ => strings.codexSpaceFailed,
      };
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final CodexSpace? current = chat.codexSpaces.active;
    if (current == null || chat.codexSpaces.spaces.length < 2) {
      return const SizedBox.shrink();
    }
    return TextButton(
      onPressed: chat.switchingSpace ? null : () => _open(context),
      style: TextButton.styleFrom(
        visualDensity: VisualDensity.compact,
        padding: const EdgeInsets.symmetric(horizontal: 8),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(
            current.personal ? Icons.person_outline : Icons.business_outlined,
            size: 16,
          ),
          const SizedBox(width: 4),
          Flexible(
            child: Text(
              context.l10n.codexSpace(current.personal, current.number),
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (chat.switchingSpace)
            const Padding(
              padding: EdgeInsets.only(left: 6),
              child: SizedBox.square(
                dimension: 13,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
            )
          else
            const Icon(Icons.expand_more, size: 18),
        ],
      ),
    );
  }
}
