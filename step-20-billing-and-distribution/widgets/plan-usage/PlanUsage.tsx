import { KpiCard, KpiGrid, Panel, StatusBadge } from "../shared/components";
import { useStockroomApp } from "../shared/useStockroomApp";

interface PlanItem {
  id: "free" | "pro" | "team";
  name: string;
  monthlyPriceUsd: number;
  monthlyLimit: number;
  description: string;
}

interface PlanUsagePayload extends Record<string, unknown> {
  orgName?: string;
  plan: "free" | "pro" | "team";
  planName: string;
  periodMonth: string;
  used: number;
  limit: number;
  remaining: number;
  listingMode?: string;
  availablePlans?: PlanItem[];
}

export function PlanUsage() {
  const { app, isConnected, connectionError, payload, safeAreaStyle } =
    useStockroomApp<PlanUsagePayload>("StockroomPlanUsage");

  if (connectionError) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-banner sr-banner--error">
          {connectionError instanceof Error ? connectionError.message : String(connectionError)}
        </div>
      </div>
    );
  }

  if (!isConnected || !payload) {
    return (
      <div className="sr-shell" style={safeAreaStyle}>
        <div className="sr-sub">Loading company plan and monthly usage…</div>
      </div>
    );
  }

  const limit = Math.max(1, Number(payload.limit ?? 100));
  const used = Math.max(0, Number(payload.used ?? 0));
  const pct = Math.min(100, Math.round((used / limit) * 100));
  const atLimit = used >= limit;
  const isChatGptDirectory = payload.listingMode === "chatgpt_directory";

  return (
    <div className="sr-shell" style={safeAreaStyle}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            {payload.orgName ? `${payload.orgName} — ` : ""}Plan & Monthly Usage
          </h2>
          <p className="sr-sub">
            Period {payload.periodMonth} · Metered atomically per company (`org`)
          </p>
        </div>
        <StatusBadge
          tone={atLimit ? "danger" : payload.plan === "free" ? "warn" : "success"}
          text={`${payload.planName} Plan`}
        />
      </div>

      <KpiGrid>
        <KpiCard label="PLAN" value={payload.planName} />
        <KpiCard label="USED UNITS" value={`${used} / ${limit}`} />
        <KpiCard label="REMAINING" value={payload.remaining} />
      </KpiGrid>

      <div style={{ marginBottom: 12 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 12,
            marginBottom: 4,
          }}
        >
          <span>Monthly quota consumption</span>
          <strong>{pct}%</strong>
        </div>
        <div
          style={{
            height: 10,
            borderRadius: 999,
            background: "var(--sr-line)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              width: `${Math.max(2, pct)}%`,
              height: "100%",
              background: atLimit ? "var(--sr-danger)" : "var(--sr-accent)",
            }}
          />
        </div>
      </div>

      {!isChatGptDirectory && payload.availablePlans && payload.availablePlans.length > 0 ? (
        <Panel
          title="Plans (Upgrade Outside Chat)"
          subtitle="Payments run exclusively on Stripe Checkout pages — never inside chat or widgets."
        >
          <div style={{ display: "grid", gap: 8 }}>
            {payload.availablePlans.map((p) => (
              <div
                key={p.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  padding: "6px 8px",
                  borderRadius: 8,
                  border: "1px solid var(--sr-line)",
                  background: "var(--sr-surface)",
                }}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: 13 }}>
                    {p.name} — ${p.monthlyPriceUsd}/mo ({p.monthlyLimit} units)
                  </div>
                  <div className="sr-sub">{p.description}</div>
                </div>
                {p.id !== payload.plan && p.id !== "free" ? (
                  <button
                    type="button"
                    className="sr-btn sr-btn--active"
                    disabled={!app}
                    onClick={() =>
                      void app?.sendMessage({
                        role: "user",
                        content: [
                          {
                            type: "text",
                            text: `Please upgrade my company to the ${p.id} plan.`,
                          },
                        ],
                      })
                    }
                  >
                    Upgrade
                  </button>
                ) : (
                  <StatusBadge
                    tone={p.id === payload.plan ? "success" : "neutral"}
                    text={p.id === payload.plan ? "Current" : "Base"}
                  />
                )}
              </div>
            ))}
          </div>
        </Panel>
      ) : (
        <div className="sr-banner sr-banner--info">
          Directory listing mode active: quota limits apply without in-chat checkout promotion.
        </div>
      )}
    </div>
  );
}
