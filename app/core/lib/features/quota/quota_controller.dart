import 'package:flutter/foundation.dart';

import '../../core/backend/backend_client.dart';

class QuotaController extends ChangeNotifier {
  QuotaController({required BackendClient backendClient})
      : _backendClient = backendClient;

  final BackendClient _backendClient;
  int _quotaScheduleRevision = 0;
  int _codexWorkspaceRevision = 0;

  int get quotaScheduleRevision => _quotaScheduleRevision;
  int get codexWorkspaceRevision => _codexWorkspaceRevision;

  UsageReport? _lastUsageReport;
  // Bumped on a machine switch, so a reply still in flight from the previous
  // host is not merged into the new host's report.
  int _reportGeneration = 0;

  /// The most recent quota report, kept so the usage and scheduler screens can
  /// paint the previous numbers immediately instead of holding a spinner for a
  /// round trip that reaches Anthropic and OpenAI. Cleared on a machine switch,
  /// since quota belongs to the host's credentials.
  UsageReport? get lastUsageReport => _lastUsageReport;

  /// Queries every quota source, or only [source]. A single-source result is
  /// merged into [lastUsageReport] and the merged report returned, so sources
  /// queried separately can land one at a time.
  Future<UsageReport> usageReport({String? source}) async {
    final int generation = _reportGeneration;
    final int revision = _codexWorkspaceRevision;
    final UsageReport report = await _backendClient.usageReport(source: source);
    if (generation != _reportGeneration) return report;
    final UsageReport? last = _lastUsageReport;
    if (revision != _codexWorkspaceRevision &&
        (source == null || source == 'codex')) {
      return last ?? report.withoutAgent('codex');
    }
    return _lastUsageReport =
        source == null || last == null ? report : last.merge(report);
  }

  Future<QuotaScheduleSnapshot> quotaSchedules() =>
      _backendClient.quotaSchedules();

  Future<QuotaSchedule> createQuotaSchedule({
    required String sourceKey,
    required String agentKey,
    required String sessionId,
    required String prompt,
    String? codexSpaceId,
    String? targetResetsAt,
    bool replaceExisting = false,
  }) async {
    return _backendClient.createQuotaSchedule(
      sourceKey: sourceKey,
      agentKey: agentKey,
      sessionId: sessionId,
      prompt: prompt,
      codexSpaceId: codexSpaceId,
      targetResetsAt: targetResetsAt,
      replaceExisting: replaceExisting,
    );
  }

  Future<void> cancelQuotaSchedule(String id) =>
      _backendClient.cancelQuotaSchedule(id);

  void clearUsageReport() {
    _reportGeneration += 1;
    _lastUsageReport = null;
  }

  void quotaSchedulesChanged() {
    _quotaScheduleRevision += 1;
    notifyListeners();
  }

  /// Switch only the Codex meters and schedules. Other agents may still have
  /// independent requests in flight on this machine.
  void codexWorkspaceChanged() {
    _codexWorkspaceRevision += 1;
    _lastUsageReport = _lastUsageReport?.withoutAgent('codex');
    quotaSchedulesChanged();
  }
}
