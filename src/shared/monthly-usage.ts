import { convertedUsageUsd, type Currency } from "./currency.ts";

export type MonthlyUsage = { readonly month: string; readonly collectedAt: string } & (
  | { readonly status: "available"; readonly minutes: string; readonly grossUsd: string; readonly discountUsd: string; readonly netUsd: string }
  | { readonly status: "permission" | "empty" | "unavailable" }
);

export function isMonthlyUsage(value: unknown): value is MonthlyUsage {
  if (!value || typeof value !== "object" || !("month" in value) || typeof value.month !== "string"
    || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value.month) || !("collectedAt" in value)
    || typeof value.collectedAt !== "string" || !value.collectedAt.startsWith(value.month + "-")
    || !Number.isFinite(Date.parse(value.collectedAt)) || !("status" in value)) return false;
  if (value.status !== "available") return value.status === "permission" || value.status === "empty" || value.status === "unavailable";
  return ["minutes", "grossUsd", "discountUsd", "netUsd"].every(key => {
    const field: unknown = Reflect.get(value, key);
    return typeof field === "string" && /^\d{1,18}(?:\.\d{1,18})?$/.test(field);
  });
}

export function usageLine(usage: MonthlyUsage, locale: string, currency: Currency): string {
  const t = Object.entries(labels).find(([key]) => key === locale)?.[1] ?? labels.en;
  const prefix = [t.title, usage.month + " (" + usage.collectedAt.slice(0, 16).replace("T", " ") + " UTC)"];
  if (usage.status !== "available") return [...prefix, t[usage.status]].join(" · ");
  return [...prefix, usage.minutes + " min", t.gross + " " + usage.grossUsd + " USD",
    t.discount + " " + usage.discountUsd + " USD", t.net + " " + usage.netUsd + " USD",
    convertedUsageUsd(usage.netUsd, currency, locale)].filter(Boolean).join(" · ");
}

const labels = {
  "en": { title: "Repository · GitHub Actions runners (UTC)", gross: "Gross", discount: "Discount", net: "Net usage", permission: "Check GitHub billing read access", empty: "No runner usage reported", unavailable: "Usage unavailable" },
  "ko": { title: "저장소별 GitHub Actions 러너 사용액(UTC)", gross: "할인 전", discount: "할인", net: "할인 후 사용액", permission: "GitHub 청구 정보 읽기 권한을 확인하세요", empty: "보고된 러너 사용량 없음", unavailable: "사용량 조회 불가" },
  "zh-Hans": { title: "仓库 GitHub Actions 运行器（UTC）", gross: "原价", discount: "折扣", net: "净费用", permission: "请检查 GitHub 账单读取权限", empty: "暂无运行器用量", unavailable: "用量不可用" },
  "hi": { title: "रिपॉज़िटरी के GitHub Actions रनर (UTC)", gross: "कुल", discount: "छूट", net: "शुद्ध उपयोग", permission: "GitHub बिलिंग पढ़ने की अनुमति जाँचें", empty: "रनर उपयोग उपलब्ध नहीं", unavailable: "उपयोग उपलब्ध नहीं" },
  "es": { title: "Runners de GitHub Actions del repositorio (UTC)", gross: "Bruto", discount: "Descuento", net: "Importe neto", permission: "Verifica el permiso de lectura de facturación de GitHub", empty: "Sin datos de uso de runners", unavailable: "Consumo no disponible" },
  "fr": { title: "Runners GitHub Actions du dépôt (UTC)", gross: "Brut", discount: "Remise", net: "Montant net", permission: "Vérifiez les droits de lecture de la facturation GitHub", empty: "Aucune utilisation signalée", unavailable: "Utilisation indisponible" },
} as const;
