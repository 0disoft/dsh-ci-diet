import { readFileSync, statSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { impact, type Forecast } from "../core/analysis/impact.ts";
import { PatchStore } from "../core/patch/store.ts";
import { DEFAULT_CONFIG } from "../core/data/default-config.ts";
import { loadPortfolioProfile } from "../core/portfolio/profile.ts";
import { escapeHtml } from "../core/report/html.ts";
import { actionOptions } from "./options.ts";
import { workspacePaths, writeNewOutput, writeCommandError, type CliContext } from "./context.ts";

export function impactCommand(argv: readonly string[], context: CliContext) {
  try {
    if (argv.includes("--help")) {
      context.stdout.write(
        "ci-diet impact [--period monthly|quarterly] [--portfolio profile.json] [--change ID --forecast file.json] [--reconciliation ID] [--format text|json|html] [--out file]\n",
      );
      return 0;
    }
    const args = actionOptions(
      argv,
      [
        "--period",
        "--portfolio",
        "--cwd",
        "--state-dir",
        "--change",
        "--forecast",
        "--format",
        "--json",
        "--out",
        "--reconciliation",
      ],
      "impact",
    );
    const { root, stateDir } = workspacePaths(context, args);
    const period = args.get("--period") ?? "monthly",
      format = args.has("--json") ? "json" : (args.get("--format") ?? "text");
    if (
      (period !== "monthly" && period !== "quarterly") ||
      !["text", "html", "json"].includes(format)
    )
      throw new Error("INVALID_IMPACT_OPTIONS");
    const profile = args.get("--portfolio");
    const settings = profile
      ? loadPortfolioProfile(resolve(context.cwd, profile), DEFAULT_CONFIG)
      : null;
    const config = settings?.config ?? DEFAULT_CONFIG;
    const paths: string[] = [];
    const unavailable: string[] = [];
    for (const path of settings?.paths ?? [root]) {
      try {
        paths.push(realpathSync.native(path));
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (!settings || typeof code !== "string" || !["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(code))
          throw error;
        unavailable.push("GIT_CHECKOUT_UNAVAILABLE " + code + " " + JSON.stringify(path));
      }
    }
    const file = args.get("--forecast");
    let forecast: Forecast | undefined;
    if (file) {
      const path = resolve(context.cwd, file),
        stat = statSync(path);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("INVALID_FORECAST");
      forecast = JSON.parse(readFileSync(path, "utf8"));
    }
    const report = impact(
      new PatchStore(stateDir, config.storage),
      paths,
      config.storage.workflowMaxBytes,
      context.clock.now(),
      period,
      { forecast, changeId: args.get("--change"), reconciliation: args.get("--reconciliation") },
    );
    report.gaps.push(...unavailable);
    const lines = [
      "CI Diet · " + period,
      report.from + " → " + report.through,
      "Applied journal entries only. Observations and billing windows do not establish causal savings.",
      ...Object.entries(report.counts).map(([k, v]) => k + "  " + v),
      ...Object.entries(report.rates).map(
        ([k, v]) => k + "  " + (v === null ? "—" : (v * 100).toFixed(1) + "%"),
      ),
      ...report.gaps,
      ...report.repositories.flatMap((r) => [
        r.repository,
        ...r.changes.map((c) =>
          [
            c.changeId,
            c.file,
            c.state,
            c.outcome,
            c.observedMedianSeconds === null ? "—" : c.observedMedianSeconds + "s",
          ].join(" · "),
        ),
      ]),
      ...(report.forecast
        ? ["Forecast vs observed", JSON.stringify(report.forecast, null, 2)]
        : []),
      ...(report.billing
        ? ["Billing (separate scope)", JSON.stringify(report.billing, null, 2)]
        : []),
    ];
    const text = lines.join("\n").replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : " "));
    const result =
      format === "json"
        ? JSON.stringify(report, null, 2)
        : format === "html"
          ? '<!doctype html><meta charset="utf-8"><title>CI Diet impact</title><style>body{max-width:64rem;margin:3rem auto;padding:1rem;color:#18394a}pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.65}</style><h1>CI Diet impact</h1><pre>' +
            escapeHtml(text) +
            "</pre>"
          : text;
    writeNewOutput(context, context.cwd, args.get("--out"), result + "\n");
    return unavailable.length > 0 || report.gaps.includes("MISSING_BINDING") ? 3 : 0;
  } catch (error) {
    writeCommandError(context, error);
    return 1;
  }
}
