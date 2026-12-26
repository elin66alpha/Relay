import 'package:flutter/widgets.dart';

import '../settings/app_settings_controller.dart';

class AppScope extends InheritedNotifier<AppSettingsController> {
  const AppScope({
    required AppSettingsController controller,
    required super.child,
    super.key,
  }) : super(notifier: controller);

  static AppSettingsController settingsOf(BuildContext context) {
    return context.dependOnInheritedWidgetOfExactType<AppScope>()!.notifier!;
  }

  static AppStrings stringsOf(BuildContext context) {
    return AppStrings(settingsOf(context).language);
  }
}

extension AppStringsContext on BuildContext {
  AppStrings get l10n => AppScope.stringsOf(this);
  AppSettingsController get appSettings => AppScope.settingsOf(this);
}

class AppStrings {
  const AppStrings(this.appLanguage);

  final AppLanguage appLanguage;
  bool get isZh => appLanguage == AppLanguage.zh;

  String get appName => 'Relay';
  String get home => isZh ? '首页' : 'Home';
  String get tutorialHomeTitle => isZh ? '浏览全部教程' : 'Browse all articles';
  String get notConnected => isZh ? '未连接机器' : 'No machine connected';
  String get codexSpaces => isZh ? 'Codex 空间' : 'Codex workspaces';
  String codexSpace(bool personal, int number) => personal
      ? (isZh ? '个人空间 $number' : 'Personal $number')
      : (isZh ? '组织空间 $number' : 'Organization $number');
  String get codexSwitchHint => isZh
      ? '切换会影响连接此后端的所有设备。每个空间有单独的聊天记录，项目目录保持不变。'
      : 'Switching affects all devices on this backend. Each workspace has its own chats. The project folder stays the same.';
  String get codexSpaceLogin =>
      isZh ? '空间不可用，请在后端主机检查登录' : 'Unavailable. Check the login on the host.';
  String get codexSpaceBusy => isZh
      ? '请等待所有 Codex 任务结束后再切换'
      : 'Wait for all Codex tasks to finish before switching.';
  String get codexSpaceFailed => isZh
      ? '未能确认 Codex 空间，请刷新后重试'
      : 'Could not confirm the Codex workspace. Refresh and try again.';
  String get cliAgents => isZh ? 'CLI 智能体' : 'CLI agents';
  String unavailableAgentsCount(int count) =>
      isZh ? '另有 $count 个不可用' : '$count unavailable';
  String get resyncSessions =>
      isZh ? '刷新会话（同步到当前工作区）' : 'Refresh sessions for the current workspace';
  String get groupChat => isZh ? '蜂群' : 'Swarm';
  String get newGroup => isZh ? '新建蜂群' : 'New swarm';
  String get groupName => isZh ? '蜂群名称' : 'Swarm name';
  String get groupMembers => isZh ? '成员' : 'Members';
  String get manageMembers => isZh ? '管理成员' : 'Manage members';
  String get changeWorkDirectory => isZh ? '更改工作目录' : 'Change work directory';
  String get changeWorkDirectoryHint => isZh
      ? '更改目录会重置受影响成员的会话。'
      : "Changing a directory resets the affected members' sessions.";
  String get deleteGroup => isZh ? '删除蜂群' : 'Delete swarm';
  String get deleteGroupConfirm =>
      isZh ? '删除该蜂群及其聊天记录？' : 'Delete this swarm and its transcript?';
  String get clearTranscript => isZh ? '清空记录' : 'Clear transcript';
  String get clearSwarmTitle => isZh ? '清空蜂群记录？' : 'Clear this swarm?';
  String get clearSwarmBody => isZh
      ? '删除全部聊天记录，并重置每个成员的会话（包括其他机器上的成员），成员会忘记之前的内容。工作目录里的文件不受影响。'
      : "Delete the whole transcript and reset every member's session, including members on other machines, so they forget it. Files in the work trees are not changed.";
  String get you => isZh ? '你' : 'You';
  String get groupNeedsMention => isZh
      ? '还没有成员发言，请用 @ 指定第一个回答的成员，例如 @claude'
      : 'No member has spoken yet: @mention who should answer first, e.g. @claude';
  String swarmUnsummoned(String names) => isZh
      ? '本轮接力已达上限，未召唤：$names。需要的话 @ 它继续。'
      : 'This round reached its hand-off limit and did not summon: $names. @mention them to continue.';
  String get noGroups => isZh ? '还没有蜂群' : 'No swarms yet';
  String get groupEmptyHint =>
      isZh ? '用 @ 召唤成员，例如 @claude' : 'Mention a member with @, e.g. @claude';
  String get groupComposerHint =>
      isZh ? '输入消息，用 @ 召唤成员' : 'Message — use @ to summon members';
  String get selectMembers =>
      isZh ? '请至少选择一个成员。' : 'Select at least one member.';
  String get swarmWorkTree => isZh ? '工作目录 (work tree)' : 'Work tree';
  String get swarmWorkTreeDefault =>
      isZh ? '默认（当前工作区）' : 'Default (current workspace)';
  String get swarmChooseWorkTree => isZh ? '选择工作目录' : 'Choose work tree';
  String get swarmNameOptional =>
      isZh ? '可不填，自动命名' : 'Optional — named automatically';
  String get swarmPickMembersHint => isZh
      ? '点选 agent 加入蜂群；再点成员可设置它'
      : 'Tap an agent to add it; tap a member again to configure it';
  String swarmThisMachine(String name) =>
      isZh ? '本机 · $name' : 'This machine · $name';
  String swarmMachineUnavailable(String reason) =>
      isZh ? '不可用：$reason' : 'Unavailable: $reason';
  String get swarmMachineNoAgents =>
      isZh ? '这台机器没有可用的 agent' : 'No usable agents on this machine';
  String get swarmMemberNotLinked =>
      isZh ? '此设备未连接该机器' : 'This device is not connected to that machine';
  String get swarmRemoteSettingsHint => isZh
      ? '模型、思考深度与权限沿用该机器上的设置'
      : "Model, effort, and permission follow that machine's own settings";
  String get swarmMemberWorkdir =>
      isZh ? '该机器上的工作目录' : 'Work directory on that machine';
  String get swarmMemberWorkdirDefault =>
      isZh ? '默认（该机器的默认目录）' : "Default (that machine's default)";
  String get swarmWorkTreeShared =>
      isZh ? '本机所有成员共用' : "Shared by this machine's members";
  String get memberNickname => isZh ? '昵称（仅本蜂群）' : 'Nickname (this swarm)';
  String get memberNicknameHint =>
      isZh ? '留空则用默认名称' : 'Leave blank to use the default name';
  String get memberPrompt => isZh ? '工作 / 提示词' : 'Task / prompt';
  String get memberPromptHint => isZh
      ? '这个成员在本蜂群里的工作内容，仅在此蜂群生效'
      : "This member's job in this swarm — applies only here";
  String editMemberTitle(String label) =>
      isZh ? '配置 $label' : 'Configure $label';
  String get saveSwarmTemplate => isZh ? '保存为模板' : 'Save as template';
  String get importSwarmTemplate => isZh ? '导入模板' : 'Import template';
  String get swarmTemplateSaved => isZh ? '模板已下载' : 'Template downloaded';
  String swarmTemplateImported(String name) =>
      isZh ? '已从模板创建「$name」' : 'Created "$name" from template';
  String get swarmTemplateInvalid => isZh ? '模板文件无效' : 'Invalid template file';
  String swarmTemplateFailed(Object err) =>
      isZh ? '模板操作失败：$err' : 'Template operation failed: $err';
  String get browse => isZh ? '浏览' : 'Browse';
  String get usage => isZh ? '额度' : 'Usage';
  String get usageQuery => isZh ? '额度查询' : 'Quota usage';
  String get loadingUsage => isZh ? '正在查询额度...' : 'Loading quota...';
  String get fiveHourQuota => isZh ? '5 小时' : '5 hours';
  String get weeklyQuota => isZh ? '本周' : 'This week';
  String get remaining => isZh ? '剩余' : 'remaining';
  String get refreshAt => isZh ? '刷新' : 'Refresh';
  String usageAsOf(String value) => isZh ? '截至 $value' : 'As of $value';
  String get usageStale => isZh ? '上次成功结果' : 'Stale';
  String get quotaWindowReset =>
      isZh ? '配额窗口已重置，等待最新数据' : 'Window reset — awaiting fresh data';
  String get fiveHourQuotaShort => isZh ? '5小时' : '5h';
  String get weeklyQuotaShort => isZh ? '本周' : 'Week';
  String get cursorModelsQuota => isZh ? 'Cursor 模型' : 'Cursor models';
  String get apiModelsQuota => isZh ? '其他模型' : 'API models';
  String get cursorModelsQuotaShort => isZh ? '模型' : 'Models';
  String get apiModelsQuotaShort => 'API';
  String get quotaResetShort => isZh ? '已重置' : 'Reset';
  String get agyQuotaStripHint =>
      isZh ? '请在「额度查询」中查看额度' : 'Open Quota usage to view quota';
  String get contextUsage => isZh ? '上下文' : 'Context';
  String resetsIn(Duration left) =>
      isZh ? '${resetsInShort(left)}后重置' : 'Resets in ${resetsInShort(left)}';

  /// Time until a quota window resets, compact enough for the composer strip.
  String resetsInShort(Duration left) {
    final int minutes = left.inMinutes < 1 ? 1 : left.inMinutes;
    final int days = minutes ~/ (24 * 60);
    final int hours = minutes ~/ 60 % 24;
    final int mins = minutes % 60;
    // The smaller unit is dropped when it is zero: "5天", not "5天0小时".
    if (days > 0) {
      if (hours == 0) return isZh ? '$days天' : '${days}d';
      return isZh ? '$days天$hours小时' : '${days}d ${hours}h';
    }
    if (hours > 0) {
      if (mins == 0) return isZh ? '$hours小时' : '${hours}h';
      return isZh ? '$hours小时$mins分' : '${hours}h ${mins}m';
    }
    return isZh ? '$mins分' : '${mins}m';
  }

  String get quotaScheduler => isZh ? '定时消息' : 'Scheduled messages';
  String scheduledMessageAt(String time) =>
      isZh ? '定时消息 · $time 发送' : 'Scheduled message · sends at $time';
  String get prompt => isZh ? '消息内容' : 'Message';
  String scheduleUpdated(String agent) =>
      isZh ? '已更新 $agent 的预设消息。' : 'Updated scheduled message for $agent.';
  String scheduleFailed(Object err) =>
      isZh ? '预设消息失败：$err' : 'Scheduled message failed: $err';
  String get messageRequired => isZh ? '请输入消息内容。' : 'Enter a message.';
  String get clearSchedule => isZh ? '清除已排程' : 'Clear scheduled';
  String scheduleCleared(String agent) =>
      isZh ? '已清除 $agent 的预设消息。' : 'Cleared scheduled message for $agent.';

  String get unavailable => isZh ? '暂未开放' : 'Not available yet';
  String get unknown => isZh ? '未知' : 'Unknown';
  String get status => isZh ? '状态' : 'Status';
  String workDirectoryLine(String path) =>
      isZh ? '工作目录：$path' : 'Work directory: $path';
  String systemUptimeLine(String value) =>
      isZh ? '系统运行：$value' : 'System uptime: $value';
  String processUptimeLine(String value) =>
      isZh ? '进程运行：$value' : 'Process uptime: $value';
  String publicBaseUrlLine(String value) =>
      isZh ? '公网地址：$value' : 'Public URL: $value';
  String diagnosticsGeneratedLine(String value) =>
      isZh ? '诊断时间：$value' : 'Diagnostics time: $value';
  String diagnosticsRuntimeLine(String platform, String arch, String node) =>
      isZh ? '运行环境：$platform/$arch，$node' : 'Runtime: $platform/$arch, $node';
  String diagnosticsListenLine(String host, int port) =>
      isZh ? '监听地址：$host:$port' : 'Listening on: $host:$port';
  String diagnosticsWorkdirLine({
    required bool exists,
    required bool writable,
  }) =>
      isZh
          ? '工作目录状态：${exists ? '存在' : '不存在'}，${writable ? '可写' : '不可写'}'
          : 'Workdir state: ${exists ? 'exists' : 'missing'}, ${writable ? 'writable' : 'not writable'}';
  String get diagnosticsAgentsHeader => isZh ? 'CLI 检查：' : 'CLI checks:';
  String diagnosticsAgentLine(
    String label, {
    required bool available,
    required bool? loggedIn,
    required String path,
  }) {
    final String login = loggedIn == null
        ? (isZh ? '登录未知' : 'login unknown')
        : (loggedIn
            ? (isZh ? '已登录' : 'logged in')
            : (isZh ? '未登录' : 'not logged in'));
    final String cli =
        available ? (isZh ? '可执行' : 'available') : (isZh ? '未找到' : 'not found');
    final String suffix = path.isEmpty ? '' : ' ($path)';
    return '- $label: $cli, $login$suffix';
  }

  String get diagnosticsStorageHeader => isZh ? '存储文件：' : 'Storage files:';
  String diagnosticsStorageLine(
    String name, {
    required bool exists,
    required bool writable,
    required String size,
  }) =>
      isZh
          ? '- $name：${exists ? '存在' : '不存在'}，${writable ? '可写' : '不可写'}，$size'
          : '- $name: ${exists ? 'exists' : 'missing'}, ${writable ? 'writable' : 'not writable'}, $size';
  String get deviceTokens => isZh ? '设备 Token' : 'Device tokens';
  String get noDeviceTokens => isZh ? '没有设备 Token。' : 'No device tokens.';
  String get currentDeviceToken => isZh ? '当前设备' : 'Current device';
  String get revokedDeviceToken => isZh ? '已吊销' : 'Revoked';
  String tokenCreatedAt(String value) => isZh ? '创建：$value' : 'Created: $value';
  String tokenRevokedAt(String value) => isZh ? '吊销：$value' : 'Revoked: $value';
  String tokenUsedBy(String value) => isZh ? '使用端：$value' : 'Used by: $value';
  String tokenLastUsedAt(String value) =>
      isZh ? '最近使用：$value' : 'Last used: $value';
  String get revokeToken => isZh ? '吊销' : 'Revoke';
  String get deleteToken => isZh ? '删除' : 'Delete';
  String get revokeCurrentTokenTitle =>
      isZh ? '吊销当前设备 Token？' : 'Revoke this device token?';
  String get revokeCurrentTokenBody => isZh
      ? '这会让本设备的下一次 API 请求返回 401。继续后需要重新导入有效凭证。'
      : 'The next API request from this device will return 401. You will need to import a valid credential again.';
  String tokenRevoked(String label) => isZh ? '已吊销 $label。' : 'Revoked $label.';
  String tokenRevokeFailed(Object err) =>
      isZh ? '吊销 Token 失败：$err' : 'Token revoke failed: $err';
  String tokenDeleted(String label) => isZh ? '已删除 $label。' : 'Deleted $label.';
  String tokenDeleteFailed(Object err) =>
      isZh ? '删除 Token 失败：$err' : 'Token delete failed: $err';
  String get fileSystem => isZh ? '文件系统' : 'File system';
  String get currentFolder => isZh ? '当前文件夹' : 'Current folder';
  String get parentFolder => isZh ? '上一级' : 'Parent folder';
  String get showHiddenFiles => isZh ? '显示隐藏文件' : 'Show hidden files';
  String get hideHiddenFiles => isZh ? '不显示隐藏文件' : 'Hide hidden files';
  String get emptyFolder => isZh ? '这个文件夹是空的。' : 'This folder is empty.';
  String get loadingFiles => isZh ? '正在读取文件...' : 'Loading files...';
  String get uploadFile => isZh ? '上传文件' : 'Upload file';
  String get newFolder => isZh ? '新建文件夹' : 'New folder';
  String get folderName => isZh ? '文件夹名称' : 'Folder name';
  String folderCreated(String name) =>
      isZh ? '已创建文件夹：$name' : 'Created folder: $name';
  String createFolderFailed(Object err) =>
      isZh ? '新建文件夹失败：$err' : 'Failed to create folder: $err';
  String get download => isZh ? '下载' : 'Download';
  String get cannotPreviewFile =>
      isZh ? '无法预览此文件。' : 'Cannot preview this file.';
  String get filePreviewTruncated =>
      isZh ? '仅显示前 512 KiB。' : 'Only the first 512 KiB is shown.';
  String get viewSource => isZh ? '查看源码' : 'View source';
  String get viewRenderedMarkdown => isZh ? '渲染预览' : 'Rendered preview';
  String get openLinkTitle => isZh ? '在浏览器中打开？' : 'Open in browser?';
  String get openLink => isZh ? '打开' : 'Open';
  String get cannotOpenLink => isZh ? '无法打开此链接。' : 'Cannot open this link.';
  String get linkedFileNotFound =>
      isZh ? '文件不存在或无权访问。' : 'The file does not exist or is not accessible.';
  String get dragDropUpload => isZh
      ? '桌面端与 Web 端可以把文件拖到此页上传。'
      : 'On desktop and web, drag files onto this page to upload.';
  String get dropFilesToUpload => isZh ? '拖动文件即可上传' : 'Drop files to upload';
  String dropFilesToDirectory(String path) =>
      isZh ? '松开鼠标上传到：$path' : 'Release to upload into: $path';
  String uploadingFile(String name) => isZh ? '正在上传：$name' : 'Uploading: $name';
  String uploadComplete(int count) =>
      isZh ? '已上传 $count 个文件。' : '$count file(s) uploaded.';
  String uploadFailed(Object err) => isZh ? '上传失败：$err' : 'Upload failed: $err';
  String downloadFailed(Object err) =>
      isZh ? '下载失败：$err' : 'Download failed: $err';
  String downloadProgress(String name, int percent) =>
      isZh ? '正在下载 $name（$percent%）' : 'Downloading $name ($percent%)';
  String downloadIndeterminate(String name) =>
      isZh ? '正在下载 $name…' : 'Downloading $name…';
  String get downloadComplete => isZh ? '下载完成' : 'Download complete';
  String get downloadFailedTitle => isZh ? '下载失败' : 'Download failed';
  String savedTo(String location) =>
      isZh ? '已保存到：$location' : 'Saved to: $location';
  String get savedToBrowserDownloads =>
      isZh ? '已下载到浏览器的下载文件夹。' : 'Saved to your browser’s downloads folder.';
  String downloadTooLarge(String limit) => isZh
      ? '文件超过下载上限（$limit），无法下载。'
      : 'This download exceeds the size limit ($limit) and was blocked.';
  String uploadTooLarge(String name, String limit) => isZh
      ? '$name 超过上传上限（$limit），未上传。'
      : '$name exceeds the upload limit ($limit) and was not uploaded.';
  String get setAsWorkPath => isZh ? '设为工作路径' : 'Set as work path';
  String currentWorkPath(String path) =>
      isZh ? '当前工作路径：$path' : 'Work path: $path';
  String get workPathTag => isZh ? '工作路径' : 'Work path';
  String get transferLimitHint => isZh
      ? '单次下载（含打包文件夹）上限 300 MB，单个上传文件上限 100 MB。'
      : 'Downloads (incl. zipped folders) cap at 300 MB; each uploaded file at 100 MB.';
  String get fileTypeDirectory => isZh ? '文件夹' : 'Folder';
  String get fileTypeFile => isZh ? '文件' : 'File';
  String get fileTypeOther => isZh ? '其他' : 'Other';
  String get workdirUpdated => isZh ? '工作路径已更新。' : 'Work directory updated.';
  String get workdirBusy => isZh
      ? '当前有 agent 正在运行，请结束后再修改工作路径。'
      : 'An agent task is running. Change the work directory after it finishes.';
  String localChatSessionResetFailed(Object err) => isZh
      ? '已清空本地对话，但重置机器会话失败：$err'
      : 'Local chat was cleared, but resetting the machine session failed: $err';
  String get agentBusyRetryLater => isZh
      ? '该 agent 正在处理上一条消息，请稍后重试。'
      : 'This agent is still handling the previous message. Try again later.';
  String get agentQueued => isZh
      ? '排队中…（前一条消息还在处理）'
      : 'Queued — waiting for the current turn to finish…';
  String agentErrorLine(String error) => isZh ? '出错：$error' : 'Error: $error';
  String agentNotLoggedIn(String agent) => isZh
      ? '$agent 在后端主机上未登录，请在主机上登录后重试。'
      : '$agent is not logged in on the backend host. Log in there, then try again.';
  String agentNotLoggedInBanner(String agent) => isZh
      ? '$agent 未登录：请在后端主机上登录该 CLI。'
      : '$agent is not logged in. Log in to this CLI on the backend host.';
  String agentCliNotInstalled(String agent) => isZh
      ? '$agent 未安装在后端主机上。'
      : '$agent is not installed on the backend host.';
  String agentNeedsLogin(String agent) =>
      isZh ? '$agent 需要先在后端主机上登录。' : '$agent needs login on the backend host.';
  String agentNeedsApiKey(String agent) => isZh
      ? '$agent 需要先配置供应商和 API key。'
      : '$agent needs a provider and API key first.';
  String agentUnavailable(String agent) =>
      isZh ? '$agent 当前不可用。' : '$agent is not available.';
  String agentInstalledStatus(bool installed) => isZh
      ? '安装：${installed ? '已安装' : '未安装'}'
      : 'Installed: ${installed ? 'yes' : 'no'}';
  String agentAuthStatus(bool authed, String authKind) {
    final String label = switch (authKind) {
      'apiKey' => isZh ? 'API key' : 'API key',
      'apiKeyOptional' => isZh ? '可用' : 'Usable',
      _ => isZh ? '登录' : 'Login',
    };
    return isZh
        ? '$label：${authed ? '已就绪' : '未就绪'}'
        : '$label: ${authed ? 'ready' : 'not ready'}';
  }

  String get recheck => isZh ? '重新检查' : 'Recheck';
  String get optionalApiKey => isZh ? 'API key 可选' : 'API key optional';
  String get keyManagedOnHost => isZh ? '在主机上配置' : 'Configured on host';
  String get agentReady => isZh ? '已就绪' : 'Ready';
  String get copy => isZh ? '复制' : 'Copy';
  String get edit => isZh ? '编辑' : 'Edit';
  String get copied => isZh ? '已复制。' : 'Copied.';
  String agentStatusRefreshFailed(Object err) =>
      isZh ? '刷新智能体状态失败：$err' : 'Agent status refresh failed: $err';
  String get importCredential => isZh ? '导入凭证' : 'Import credential';
  String get scanQr => isZh ? '扫描二维码' : 'Scan QR code';
  String get pasteCredential => isZh ? '粘贴凭证' : 'Paste credential';
  String get uploadQrImage => isZh ? '上传二维码图片' : 'Upload QR image';
  String get credentialPayload => isZh ? '凭证内容' : 'Credential payload';
  String get credentialPayloadHint => isZh
      ? '粘贴终端生成的二维码内容或加密凭证 JSON'
      : 'Paste the QR payload or encrypted credential JSON generated on the machine';
  String get menu => isZh ? '菜单' : 'Menu';
  String get clearChat => isZh ? '清空当前对话' : 'Clear chat';
  String get searchChats => isZh ? '搜索对话' : 'Search chats';
  String get searchHint =>
      isZh ? '搜索当前工作目录的历史消息' : 'Search history in this workdir';
  String get currentAgentOnly => isZh ? '只搜索当前智能体' : 'Current agent only';
  String get noSearchResults => isZh ? '没有匹配结果。' : 'No matches.';
  String searchFailed(Object err) => isZh ? '搜索失败：$err' : 'Search failed: $err';
  String get exportMarkdown => isZh ? '导出 Markdown' : 'Export Markdown';
  String exportFailed(Object err) => isZh ? '导出失败：$err' : 'Export failed: $err';
  String get close => isZh ? '关闭' : 'Close';
  String get ok => isZh ? '确认' : 'OK';
  String get cancel => isZh ? '取消' : 'Cancel';
  String get clear => isZh ? '清空' : 'Clear';
  String get create => isZh ? '创建' : 'Create';
  String get delete => isZh ? '删除' : 'Delete';
  String get newSession => isZh ? '新建会话' : 'New session';
  String get sessionName => isZh ? '会话名称' : 'Session name';
  String defaultSessionName(int index) => isZh ? '会话 $index' : 'Session $index';
  String get sessionRunning => isZh ? '正在运行' : 'Running';
  String backgroundSessionFinished(String agent, String session) =>
      isZh ? '$agent · $session 已完成。' : '$agent · $session finished.';
  String sessionNeedsAnswer(String agent, String session) => isZh
      ? '$agent · $session 需要你回答。'
      : '$agent · $session needs your answer.';
  String get deleteSession => isZh ? '删除会话' : 'Delete session';
  String get renameSession => isZh ? '重命名会话' : 'Rename session';
  String deleteSessionTitle(String name) =>
      isZh ? '删除 $name？' : 'Delete $name?';
  String get deleteSessionBody => isZh
      ? '这个会话的聊天记录和机器侧上下文都会被删除，工作目录里的文件不会受影响。'
      : 'This deletes the chat history and machine-side context for this session. Files in the workdir are not changed.';
  String sessionActionFailed(Object err) =>
      isZh ? '会话操作失败：$err' : 'Session action failed: $err';
  String get keepSessionAlwaysOn =>
      isZh ? '常驻此会话' : 'Keep this session always on';
  String get stopKeepingAlwaysOn => isZh ? '取消常驻' : 'Stop keeping always on';
  String get alwaysOnLimitReached => isZh
      ? '常驻会话已满（最多 3 个），不能再开启。请到首页取消一个常驻会话。'
      : 'Always-on sessions are full (max 3). Go to Home and turn one off first.';
  String get stop => isZh ? '停止' : 'Stop';
  String get send => isZh ? '发送' : 'Send';
  String get moreChatActions => isZh ? '更多操作' : 'More actions';
  String get attachFile => isZh ? '附加文件' : 'Attach file';

  // Per-agent Model / Effort / Permission controls (composer "+" drawer).
  String get agentModel => isZh ? '模型' : 'Model';
  String get agentModelsPaid =>
      isZh ? '需要支付方式的模型' : 'Models that need a payment method';
  String get agentModelsLegacy => isZh ? '旧版模型' : 'Legacy models';
  String agentModelsCurrent(String label) =>
      isZh ? '当前：$label' : 'Current: $label';
  String get agentEffort => isZh ? '思考' : 'Effort';
  String get agentPermission => isZh ? '权限' : 'Permission';
  String get agentFastMode => isZh ? '快速模式' : 'Fast mode';
  String get agentSpeed => isZh ? '响应速度' : 'Speed';
  String agentSpeedLabel(String id, String label) => switch (id) {
        'off' => isZh ? '标准' : 'Standard',
        'on' => isZh ? '快速' : 'Fast',
        'ultrafast' => isZh ? '极速' : 'Ultrafast',
        _ => label,
      };
  String get agentFastModeHint =>
      isZh ? '以更高用量或费用换取更快响应' : 'Faster responses with increased usage or cost';
  String agentNoFast(String reason) => switch (reason) {
        'model' => isZh ? '这个模型没有快速模式' : 'This model has no Fast mode',
        'extra_usage_disabled' => isZh
            ? '需要先在 Claude 账号里开启额外用量'
            : 'Needs extra usage turned on for the Claude account',
        _ => isZh ? '当前账号不能使用快速模式' : 'Not available for this account',
      };
  String get agentUltracode => 'Ultracode';
  String get agentUltracodeHint => isZh
      ? '让 Claude 为较大的任务自动编排多个智能体，额度消耗明显更快。需要支持「极高」档的模型'
      : 'Claude plans multi-agent workflows for larger tasks and uses quota much faster. Needs a model with Extra high effort';
  String get agentModelTitle => isZh ? '选择模型' : 'Select model';
  String get agentEffortTitle => isZh ? '思考能力' : 'Effort level';
  String get agentPermissionTitle => isZh ? '权限模式' : 'Permission mode';
  String get agentEffortMinimal => isZh ? '极低' : 'Minimal';
  String get agentEffortLow => isZh ? '低' : 'Low';
  String get agentEffortMedium => isZh ? '中' : 'Medium';
  String get agentEffortHigh => isZh ? '高' : 'High';
  String get agentEffortExtraHigh => isZh ? '极高' : 'Extra high';
  String get agentEffortMax => isZh ? '最高' : 'Max';
  String get agentEffortNone => isZh ? '无' : 'None';
  String get agentEffortUltra => isZh ? '极限' : 'Ultra';
  String get agentControlsLoadFailed =>
      isZh ? '加载失败,点按重试' : 'Failed to load — tap to retry';
  String agentSettingSaveFailed(Object err) =>
      isZh ? '保存失败:$err' : 'Save failed: $err';
  String agentCliVersion(String version) =>
      isZh ? '当前版本 $version' : 'Version $version';
  String get agentUpdateCli => isZh ? '更新 CLI' : 'Update CLI';
  String agentUpdateConfirmTitle(String agent) =>
      isZh ? '更新 $agent?' : 'Update $agent?';
  String get agentUpdateConfirmBody => isZh
      ? '将在后端主机上运行 CLI 自更新,可能耗时一两分钟。完成后会刷新可用模型和思考深度。'
      : 'Runs the CLI self-update on the backend host. This can take a minute or two; available models and effort levels refresh when it finishes.';
  String get agentUpdating => isZh ? '正在更新…' : 'Updating…';
  String agentUpdateDone(String before, String after) =>
      isZh ? '更新完成:$before → $after' : 'Updated: $before → $after';
  String get agentUpdateNoChange => isZh ? '已是最新版本' : 'Already up to date';
  String agentUpdateFailed(Object err) =>
      isZh ? '更新失败:$err' : 'Update failed: $err';
  String get agentUpdateTimedOut =>
      isZh ? 'CLI 更新超时。' : 'CLI update timed out.';
  String get agentUpdateCommandFailed =>
      isZh ? 'CLI 更新命令执行失败。' : 'CLI update command failed.';

  String get retry => isZh ? '重试' : 'Retry';
  String get cancelled => isZh ? '已取消' : 'Cancelled';
  String get turnFailed => isZh ? '出错停止' : 'Stopped with an error';
  String get inputHint => isZh ? '输入消息' : 'Message';
  String get inputHintFollowUp => isZh ? '输入跟进消息…' : 'Send a follow-up…';
  String get inputHintAnswer => isZh ? '输入你的回答…' : 'Type your own answer…';
  String get askHint =>
      isZh ? '也可以在下方输入你自己的回答。' : 'Or type your own answer below.';
  String get askPlan =>
      isZh ? '按这个计划执行？选择权限：' : 'Carry out this plan? Pick a permission:';
  String get askPlanHint => isZh
      ? '要修改计划，在下方输入你的意见。'
      : 'To change the plan, type what you want below.';
  String get queuedFollowUp => isZh ? '排队中' : 'Queued';
  String get sendNow => isZh ? '立即发送' : 'Send now';
  String get steerRefused => isZh
      ? 'Codex 当前无法接收补充指令，已放回输入框。'
      : 'Codex cannot take this message now. It is back in the composer.';
  String get steerUnknown => isZh
      ? '无法确认 Codex 是否收到，请查看回复后再决定是否重发。'
      : 'Delivery to Codex is uncertain. Check the reply before resending.';
  String get turnEnding => isZh
      ? '这一轮正在结束，消息会在结束后自动发送。'
      : 'This turn is ending. Your message goes out right after it.';
  String get backgroundTasks => isZh ? '后台任务' : 'Background tasks';
  String get noBackgroundTasks =>
      isZh ? '没有正在运行的后台任务。' : 'No background tasks are running.';
  String agentProgressUpdates(int count) => isZh
      ? '思索过程 · $count 条'
      : 'Thinking · $count ${count == 1 ? 'update' : 'updates'}';
  String get agentThinking => isZh ? '思考过程' : 'Thinking';
  String agentSteps(int count) =>
      isZh ? '执行步骤 · $count 条' : '$count ${count == 1 ? 'step' : 'steps'}';
  String startChat(String agent) =>
      isZh ? '与 $agent 开始对话' : 'Start chatting with $agent';
  String get workspaces => isZh ? '工作区' : 'Workspaces';
  String get currentWorkspace => isZh ? '当前工作区' : 'Current workspace';
  String get recentWorkspaces => isZh ? '最近工作过的工作区' : 'Recent workspaces';
  String get noRecentWorkspaces =>
      isZh ? '还没有工作过的工作区。' : 'No recent workspaces yet.';
  String get alwaysOnSessions => isZh ? '常驻会话' : 'Always-on sessions';
  String get noAlwaysOnSessions => isZh
      ? '还没有常驻会话。在会话右上角点图钉即可常驻。'
      : 'No always-on sessions. Tap the pin at the top right of a chat to add one.';
  String get tutorialHomeHint => isZh
      ? '按模块分类讲解每个功能，可以搜索。'
      : 'Every feature, grouped by area, with search.';
  String get tutorialSearchHint => isZh ? '搜索教程' : 'Search the tutorial';
  String get tutorialNoMatches => isZh ? '没有找到相关文章。' : 'No articles match.';
  String get tutorialLoadFailed =>
      isZh ? '教程加载失败。' : 'Could not load the tutorial.';
  String get credentialTitle => isZh ? '机器凭证' : 'Machine credentials';
  String get currentMachine => isZh ? '当前机器' : 'Current machine';
  String get machineDetails => isZh ? '机器详情' : 'Machine details';
  String get cpuLabel => 'CPU';
  String cpuThreads(int count) => isZh ? '$count 线程' : '$count threads';
  String get memoryLabel => isZh ? '内存' : 'Memory';
  String get gpuLabel => isZh ? '显卡' : 'GPU';
  String get storageLabel => isZh ? '存储' : 'Storage';
  String storageUsage(String mount, String used, String total) => isZh
      ? '$mount  已用 $used / 总容量 $total'
      : '$mount  $used used / $total total';
  String get temperatures => isZh ? '温度' : 'Temperatures';
  String get mainboardLabel => isZh ? '主板' : 'Mainboard';
  String get noTemperatureSensors =>
      isZh ? '这台机器没有可读取的温度传感器' : 'No readable temperature sensors';
  String get enterSsh => isZh ? '进入SSH' : 'Enter SSH';
  String get sshTerminal => isZh ? 'SSH 终端' : 'SSH terminal';
  String get backToMachineDetails =>
      isZh ? '返回机器详情' : 'Back to machine details';
  String get sshTerminalExited =>
      isZh ? '终端会话已退出。' : 'The terminal session has exited.';
  String get sshTerminalReplaced =>
      isZh ? '这个终端已在另一个窗口中打开。' : 'This terminal was opened in another window.';
  String get sshTerminalConnectionFailed =>
      isZh ? '无法连接 SSH 终端。' : 'Could not connect to the SSH terminal.';
  String get browser => isZh ? '浏览器' : 'Browser';
  String get browserAddressHint =>
      isZh ? 'localhost:3000 或端口号' : 'localhost:3000 or a port';
  String get browserStarting =>
      isZh ? '正在启动后端机器上的浏览器…' : 'Starting the browser on the backend machine…';
  String get browserLoadingHint => isZh
      ? '提示：浏览器只能打开后端机器上的 localhost 和 127.0.0.1，用于本地面板测试。'
      : 'Note: the browser only opens localhost and 127.0.0.1 on the backend '
          'machine, for testing local dashboards.';
  String get browserLocalhostOnly => isZh
      ? '只能打开 localhost 或 127.0.0.1 上的地址。'
      : 'Only localhost and 127.0.0.1 addresses can be opened.';
  String browserDialog(String message) =>
      isZh ? '页面弹窗（已自动确认）：$message' : 'Page dialog (accepted): $message';
  String get browserReplaced =>
      isZh ? '这个浏览器已在另一个窗口中打开。' : 'This browser was opened in another window.';
  String get browserExited =>
      isZh ? '后端机器上的浏览器已退出。' : 'The browser on the backend machine exited.';
  String get browserBack => isZh ? '后退' : 'Back';
  String get browserReload => isZh ? '刷新页面' : 'Reload';
  String get browserKeyboard => isZh ? '键盘输入' : 'Keyboard input';
  String get browserInfo => isZh ? '关于这个浏览器' : 'About this browser';
  String get browserInfoBody => isZh
      ? '它是后端机器上的一个无头 Chrome，画面实时传到这里。\n\n'
          '能做的：\n'
          '• 打开后端机器 localhost 上的页面（输入端口号或 localhost:端口），无需端口转发\n'
          '• 点击、拖动、滚动；用键盘按钮输入文字\n'
          '• 手机上看到页面的移动版布局和触摸效果\n'
          '• 页面弹窗（alert、confirm）会自动确认并显示内容\n'
          '• 新标签里的本机链接在当前画面打开，外部链接确认后在设备上打开\n\n'
          '限制：\n'
          '• 地址栏只接受 localhost 和 127.0.0.1\n'
          '• 只有一个标签页；没有声音、文件上传下载和剪贴板\n'
          '• 每次都是全新的临时配置，页面里的登录不会保存；离开 10 分钟后关闭'
      : 'This is a headless Chrome on the backend machine, streamed here live.\n\n'
          'What it can do:\n'
          '• Open pages on the backend machine\'s localhost (a port or '
          'localhost:port), with no port forwarding\n'
          '• Tap, drag and scroll; type with the keyboard button\n'
          '• Show phones the page\'s mobile layout and touch behavior\n'
          '• Accept page alerts and confirms and show their text\n'
          '• Open new localhost tabs here, and external web links in your '
          'device browser after confirmation\n\n'
          'Limits:\n'
          '• The address bar accepts only localhost and 127.0.0.1\n'
          '• One tab; no sound, file upload or download, or clipboard\n'
          '• A fresh temporary profile each time, so sign-ins in the page do '
          'not persist; it closes 10 minutes after you leave';
  String get browserTypeHint => isZh ? '输入到页面' : 'Type into the page';
  String get testMachine => isZh ? '测试当前机器' : 'Test current machine';
  String get addMachine => isZh ? '添加机器' : 'Add machine';
  String get importOrChooseMachine =>
      isZh ? '请导入或选择一台机器' : 'Import or choose a machine';
  String get loadingStatus => isZh ? '正在获取状态...' : 'Loading status...';
  String statusLoadFailed(Object err) =>
      isZh ? '连接失败：$err' : 'Connection failed: $err';
  String get noStatus => isZh ? '未获取到状态' : 'No status received';
  String get refresh => isZh ? '刷新' : 'Refresh';
  String get importMachineCredential =>
      isZh ? '导入机器凭证' : 'Import machine credential';
  String get emptyCredentialText => isZh
      ? '导入机器上脚本生成的凭证二维码或二维码内容，然后输入凭证密码。'
      : 'Import the credential QR code or QR payload generated by the script on the machine, then enter the credential password.';
  String get deployBackendGuide =>
      isZh ? '如何部署后端？' : 'How to deploy the backend?';
  String get tryDemo => isZh ? '试用演示' : 'Try the demo';
  String get contactAuthorOnGitHub => isZh
      ? '需要一台现成的后端？请在 GitHub 联系作者'
      : 'Need a ready-made backend? Contact the author on GitHub';
  String get demoMode => isZh ? '演示模式' : 'Demo mode';
  String get demoModeBannerHint => isZh
      ? '当前为本地模拟演示，未连接真实后端。'
      : 'Replies are simulated locally with no backend connected.';
  String get exitDemo => isZh ? '退出演示' : 'Exit demo';
  String get credentialPassword => isZh ? '凭证密码' : 'Credential password';
  String get password => isZh ? '密码' : 'Password';
  String get passwordHint =>
      isZh ? '生成凭证时设置的密码' : 'Password set when generating the credential';
  String get decrypt => isZh ? '解密' : 'Decrypt';
  String get settings => isZh ? '设置' : 'Settings';
  String get notifications => isZh ? '通知' : 'Notifications';
  String get quotaAlerts => isZh ? '额度刷新提醒' : 'Quota reset alerts';
  String get taskAlerts => isZh ? '任务完成提醒' : 'Task completion alerts';
  String get tutorial => isZh ? '教程' : 'Tutorial';
  String get about => isZh ? '关于' : 'About';
  String get aboutApp => isZh ? '关于应用' : 'About this app';
  String get version => isZh ? '版本' : 'Version';
  String get checkForUpdates => isZh ? '检查更新' : 'Check for updates';
  String upToDate(String version) =>
      isZh ? '已是最新版本 $version' : 'You are on the latest version, $version';
  String updateAvailable(String version) => isZh
      ? '有新版本 $version，可在 GitHub Releases 下载'
      : 'Version $version is available on GitHub Releases';
  String updateInTestFlight(String version) => isZh
      ? '有新版本 $version，请在 TestFlight 中更新'
      : 'Version $version is available: update in TestFlight';
  String get updateCheckFailed =>
      isZh ? '无法检查更新，请稍后再试' : 'Could not check for updates. Try again later.';
  String updateAvailableTitle(String version) =>
      isZh ? '发现新版本 $version' : 'Version $version is available';
  String get updatePrompt =>
      isZh ? '现在下载并安装吗？' : 'Download and install it now?';
  String get updateNow => isZh ? '更新' : 'Update';
  String get updateLater => isZh ? '稍后' : 'Later';
  String get downloadingUpdate => isZh ? '正在下载更新…' : 'Downloading update…';
  String updateFailed(Object err) => isZh ? '更新失败：$err' : 'Update failed: $err';
  String get backendVersionLabel => isZh ? 'Relay 后端' : 'Relay backend';
  String backendUpdateAction(String version) =>
      isZh ? '更新到 $version 并重启' : 'Update to $version and restart';
  String get backendUpdateConfirm => isZh
      ? '后端会下载最新版本并重启，正在运行的任务和终端会中断。'
      : 'The backend downloads the latest release and restarts. Running turns and terminals are interrupted.';
  String get backendUpdating => isZh ? '正在更新后端…' : 'Updating the backend…';
  String backendUpdated(String version) =>
      isZh ? '后端已更新到 $version' : 'Backend updated to $version';
  String get backendUpdateUnfinished => isZh
      ? '后端更新没有完成。原因在主机上的 relay-update.log 里（系统临时目录）。'
      : 'The backend update did not finish. The reason is in relay-update.log in the host\'s temp folder.';
  String get fontSize => isZh ? '字体大小' : 'Font size';
  String get fontSizeDescription =>
      isZh ? '调整整个应用的文字大小' : 'Adjust text size across the app';
  String fontScalePercent(int value) => '$value%';
  String get resetFontSize => isZh ? '重置字体大小' : 'Reset font size';
  String get license => isZh ? '许可' : 'License';
  String get licenseText => isZh ? '私有本地工具。' : 'Private local tool.';
  String get copyright => isZh ? '© 2026 Relay' : '© 2026 Relay';
  String get aboutDescription => isZh
      ? '用于连接本机 Claude Code、Codex、Cursor、OpenCode 和 Hermes CLI 智能体的私有控制台。'
      : 'Private control surface for local Claude Code, Codex, Cursor, OpenCode, and Hermes CLI agents.';
  String get language => isZh ? '语言' : 'Language';
  String get appearance => isZh ? '外观' : 'Appearance';
  String get wallpaper => isZh ? '壁纸' : 'Wallpaper';
  String get wallpaperEntryHint => isZh
      ? '聊天背景图片，以及亚克力的模糊度和底色。'
      : 'Chat background image, plus acrylic blur and tint.';
  String get save => isZh ? '保存' : 'Save';
  String get wallpaperSaved => isZh ? '壁纸已保存' : 'Wallpaper saved';
  String get wallpaperProcessing => isZh ? '正在处理壁纸…' : 'Processing wallpaper…';
  String get wallpaperPreviewPrompt =>
      isZh ? '查看壁纸效果' : 'Preview the wallpaper';
  String get chooseWallpaper => isZh ? '选择图片' : 'Choose image';
  String get replaceWallpaper => isZh ? '更换图片' : 'Replace image';
  String get removeWallpaper => isZh ? '移除壁纸' : 'Remove wallpaper';
  String get noWallpaper => isZh ? '未设置壁纸' : 'No wallpaper';
  String get wallpaperOpacity => isZh ? '图片不透明度' : 'Image opacity';
  String get acrylicBlur => isZh ? '亚克力模糊度' : 'Acrylic blur';
  String get acrylicTint => isZh ? '亚克力底色' : 'Acrylic tint';
  String get wallpaperPreview => isZh ? '壁纸预览' : 'Wallpaper preview';
  String get wallpaperPreviewText =>
      isZh ? '文字与控件仍跟随主题。' : 'Text and controls follow your theme.';
  String get wallpaperImportError => isZh
      ? '无法使用这张图片。请选择有效的 JPG、PNG 或 WebP（最大 20 MB / 4000 万像素）。'
      : 'Cannot use this image. Choose a valid JPG, PNG or WebP (up to 20 MB / 40 MP).';
  String get wallpaperSaveError => isZh
      ? '壁纸设置未能保存，请检查设备存储后重试。'
      : 'Could not save wallpaper settings. Check device storage and try again.';
  String get online => isZh ? '在线' : 'Online';
  String get offline => isZh ? '未在线' : 'Not online';
  String get compress => isZh ? '压缩对话' : 'Compress';
  String get compressComplete => isZh ? '压缩完成' : 'Compression complete';
  String get conversationCompacted => isZh ? '对话已压缩' : 'Conversation compacted';
  String compressFailed(Object err) =>
      isZh ? '压缩失败：$err' : 'Compression failed: $err';
  String get english => 'English';
  String get chinese => '中文';
  String get systemTheme => isZh ? '跟随系统' : 'System';
  String get lightTheme => isZh ? '白天' : 'Light';
  String get darkTheme => isZh ? '黑夜' : 'Dark';
  String get fileUnreadable =>
      isZh ? '无法读取凭证。' : 'Unable to read the credential.';
  String imported(String name) => isZh ? '已导入：$name' : 'Imported: $name';
  String get importFailedTitle => isZh ? '导入失败' : 'Import failed';
  String get credentialDecryptFailed => isZh
      ? '凭证解密失败。请确认二维码和密码是否正确。'
      : 'Credential decryption failed. Check the QR code and password.';
  String credentialBackendNotOk(String host) => isZh
      ? '已解密凭证，但 $host 没有返回正常状态。'
      : 'The credential decrypted, but $host did not return a healthy status.';
  String credentialTokenRejected(String host) => isZh
      ? '已连接到 $host，但凭证 token 被拒绝。这个二维码可能已经过期，或对应 token 已被吊销。请在后端重新生成二维码，并导入最新二维码。'
      : 'Connected to $host, but the credential token was rejected. This QR may be stale, or its token was revoked. Regenerate the QR on the backend and import the latest QR.';
  String credentialHostLookupFailed(String host) => isZh
      ? '无法解析 $host。请确认二维码里的地址仍然有效；如果使用 Cloudflare quick tunnel，请在后端重新生成二维码。'
      : 'Cannot resolve $host. Make sure the QR URL is still valid. If you use Cloudflare quick tunnel, regenerate the QR on the backend.';
  String credentialConnectionRefused(String host) => isZh
      ? '能找到 $host，但后端端口拒绝连接。请确认 Relay 后端正在运行，并监听二维码里的端口。'
      : '$host resolved, but the backend port refused the connection. Make sure the Relay backend is running and listening on the QR port.';
  String credentialNetworkUnreachable(String host) => isZh
      ? '无法连接到 $host。请确认网络可用、后端在线，或 Cloudflare quick tunnel 仍在运行。'
      : 'Cannot reach $host. Make sure the network is available, the backend is online, or the Cloudflare quick tunnel is still running.';
  String credentialConnectionTimedOut(String host) => isZh
      ? '连接 $host 超时。请确认后端在线，并且二维码地址仍然有效。'
      : 'Timed out connecting to $host. Make sure the backend is online and the QR URL is still valid.';
  String credentialConnectionFailed(String host, Object err) =>
      isZh ? '无法连接到 $host：$err' : 'Could not connect to $host: $err';
  String get plaintextCredentialTitle =>
      isZh ? '使用明文 HTTP 连接？' : 'Use plaintext HTTP?';
  String plaintextCredentialBody(String host) => isZh
      ? '$host 使用 http://，请求、聊天内容、文件和 bearer token 会以明文传输。仅在可信局域网或自托管环境中继续。'
      : '$host uses http://. Requests, chat content, files, and the bearer token will travel without encryption. Continue only on a trusted local or self-hosted network.';
  String get continueImport => isZh ? '继续' : 'Continue';
  String get testingCredentialConnection =>
      isZh ? '正在验证后端连接...' : 'Testing backend connection...';
  String get credentialDecryptTimedOut => isZh
      ? '凭证解密耗时过长。请确认二维码图片有效，或在后端重新生成最新二维码后再试。'
      : 'Credential decryption took too long. Check the QR image, or regenerate the latest QR on the backend and try again.';
  String get credentialQrDecodeTimedOut => isZh
      ? '二维码图片解析耗时过长。请上传后端保存的二维码 PNG，或重新生成最新二维码后再试。'
      : 'QR image parsing took too long. Upload the backend-saved QR PNG, or regenerate the latest QR and try again.';
  String get connectionOk => isZh ? '连接正常。' : 'Connection OK.';
  String get backendNotOk => isZh ? '后端没有返回 ok。' : 'Backend did not return ok.';
  String connectionFailed(Object err) =>
      isZh ? '连接失败：$err' : 'Connection failed: $err';
  // Human-readable message for a low-level network failure, keyed by the
  // BackendException network code (see ApiTransport.networkExceptionFor).
  String networkError(String? code) {
    switch (code) {
      case 'NETWORK_HOST_LOOKUP':
        return isZh
            ? '无法解析后端地址。请检查网络连接，或确认凭证里的地址仍然有效（quick tunnel 地址会变化，需重新生成二维码）。'
            : 'Cannot resolve the backend address. Check your network, or confirm the credential URL is still valid (quick-tunnel URLs change — regenerate the QR).';
      case 'NETWORK_CONNECTION_REFUSED':
        return isZh
            ? '后端拒绝连接。请确认 Relay 后端正在运行并监听对应端口。'
            : 'The backend refused the connection. Make sure the Relay backend is running and listening on the expected port.';
      case 'NETWORK_UNREACHABLE':
        return isZh
            ? '无法连接到后端。请检查网络是否可用、后端是否在线。'
            : 'Cannot reach the backend. Check that your network is available and the backend is online.';
      case 'NETWORK_TIMEOUT':
        return isZh
            ? '连接后端超时。请确认后端在线后重试。'
            : 'Timed out reaching the backend. Make sure it is online and try again.';
      default:
        return isZh
            ? '网络错误：无法连接到后端。请检查网络后重试。'
            : 'Network error: cannot reach the backend. Check your connection and try again.';
    }
  }

  String get backendTooOld => isZh
      ? '后端版本过旧，不支持此功能。请将该机器上的 Relay 后端升级到最新版本。'
      : 'The backend is too old for this feature. Update Relay on that machine to the latest version.';

  String deleteMachine(String name) => isZh ? '删除 $name？' : 'Delete $name?';
  String get deleteMachineBody => isZh
      ? '删除后需要重新扫描这台机器的凭证二维码。'
      : 'You will need to scan this machine credential QR again.';
  String get scanQrTitle => isZh ? '扫描凭证二维码' : 'Scan credential QR';
  String get scanQrHint =>
      isZh ? '对准终端或图片里的凭证二维码。' : 'Point the camera at the credential QR code.';
  String get invalidQr => isZh
      ? '二维码不是有效的 Relay 凭证。'
      : 'The QR code is not a valid Relay credential.';
  String get clearChatTitle => isZh ? '清空当前对话？' : 'Clear this chat?';
  String get clearChatBody => isZh
      ? '删除当前会话的历史消息，并在机器上为这个会话开启新的上下文（不影响工作目录里的文件）。'
      : 'Delete this session history and start a new machine-side context for it. Files in the workdir are not changed.';
}
