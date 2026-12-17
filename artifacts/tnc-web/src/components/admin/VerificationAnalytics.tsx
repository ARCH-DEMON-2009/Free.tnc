import { useEffect, useState } from "react";
import { BarChart3 } from "lucide-react";
import { customFetch } from "@/lib/api-client/custom-fetch";

interface TierStat {
  tierId: string;
  tierName: string;
  durationHours: number;
  steps: number;
  total: number;
  completed: number;
  completionRate: number;
}

interface Analytics {
  totalSessions: number;
  successful: number;
  failed: number;
  expired: number;
  completionRate: number;
  tierStats: TierStat[];
}

export default function VerificationAnalytics() {
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      setAnalytics(await customFetch<Analytics>("/api/admin/membership/analytics"));
    } catch {
      setError("Could not load verification analytics.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  if (loading) return <p className="py-8 text-center text-sm text-slate-500">Loading analytics...</p>;
  if (error) return <p className="mt-4 border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">{error}</p>;
  if (!analytics) return null;

  const cards: Array<[string, number]> = [
    ["Total sessions", analytics.totalSessions],
    ["Successful", analytics.successful],
    ["Failed / revoked", analytics.failed],
    ["Expired", analytics.expired],
    ["Completion rate", analytics.completionRate],
  ];

  return (
    <section className="mt-6" aria-label="Verification analytics">
      <div className="flex items-center gap-2">
        <BarChart3 size={18} className="text-emerald-800" />
        <h3 className="text-lg font-black">Verification analytics</h3>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {cards.map(([label, value]) => (
          <div key={label} className="border border-slate-200 bg-white p-4">
            <span className="block text-2xl font-black text-slate-900">{label === "Completion rate" ? `${value}%` : value}</span>
            <span className="mt-1 block text-xs text-slate-500">{label}</span>
          </div>
        ))}
      </div>
      <div className="mt-5 overflow-x-auto border border-slate-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-3">Tier</th>
              <th className="px-4 py-3">Duration</th>
              <th className="px-4 py-3">Steps</th>
              <th className="px-4 py-3">Sessions</th>
              <th className="px-4 py-3">Completed</th>
              <th className="px-4 py-3">Completion rate</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {analytics.tierStats.map((tier) => (
              <tr key={tier.tierId}>
                <td className="px-4 py-3 font-semibold text-slate-900">{tier.tierName}</td>
                <td className="px-4 py-3 text-slate-700">{tier.durationHours}h</td>
                <td className="px-4 py-3 text-slate-700">{tier.steps}</td>
                <td className="px-4 py-3 text-slate-700">{tier.total}</td>
                <td className="px-4 py-3 text-slate-700">{tier.completed}</td>
                <td className="px-4 py-3 text-slate-700">{tier.completionRate}%</td>
              </tr>
            ))}
            {analytics.tierStats.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-sm text-slate-500">No tier data yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
