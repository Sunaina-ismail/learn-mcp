import type { ReactNode } from "react";

export function KpiGrid(props: { children: ReactNode }) {
  return <div className="sr-kpis">{props.children}</div>;
}

export function KpiCard(props: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="sr-kpi">
      <div className="sr-kpi-label">{props.label}</div>
      <div className="sr-kpi-value">{props.value}</div>
      {props.hint ? <div className="sr-sub">{props.hint}</div> : null}
    </div>
  );
}

export function Panel(props: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <section
      style={{
        border: "1px solid var(--sr-line)",
        borderRadius: "var(--sr-radius)",
        padding: "10px 12px",
        background: "var(--sr-surface-alt)",
      }}
    >
      <div style={{ marginBottom: 8 }}>
        <div style={{ fontWeight: 700, fontSize: 13 }}>{props.title}</div>
        {props.subtitle ? <div className="sr-sub">{props.subtitle}</div> : null}
      </div>
      {props.children}
    </section>
  );
}

export function StatusBadge(props: {
  tone: "neutral" | "success" | "warn" | "danger";
  text: string;
}) {
  const pillClass: Record<string, string> = {
    neutral: "sr-pill",
    success: "sr-pill sr-pill--delivered",
    warn: "sr-pill sr-pill--pending",
    danger: "sr-pill sr-pill--cancelled",
  };
  return <span className={pillClass[props.tone] ?? "sr-pill"}>{props.text}</span>;
}

export function BarRow(props: { label: string; amountLabel: string; pct: number }) {
  const widthPct = Math.max(2, Math.min(100, Math.round(props.pct)));
  return (
    <div style={{ display: "grid", gap: 4, marginBottom: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
        <span style={{ fontWeight: 600 }}>{props.label}</span>
        <span style={{ color: "var(--sr-sub)" }}>{props.amountLabel}</span>
      </div>
      <div
        style={{
          height: 8,
          borderRadius: 999,
          background: "var(--sr-line)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${widthPct}%`,
            height: "100%",
            background: "var(--sr-accent)",
            borderRadius: 999,
          }}
        />
      </div>
    </div>
  );
}
