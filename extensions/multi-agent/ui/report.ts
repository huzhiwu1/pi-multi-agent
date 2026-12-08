// 保留旧入口，因为桥接器和 UI 消费方仍共用这些导出。
export { RESULT_SCHEMA, parseAgentReport, reportContractViolations, validateReportRules, validateReportSchema } from "../core/report.js";
export type { ReportFile, ReportEvidence, ReportFirstError, ReportCommand } from "../core/types.js";
export { createReportEnvelope, fmtResult, pool, renderReports, skipResult, summarize } from "../run/report.js";
