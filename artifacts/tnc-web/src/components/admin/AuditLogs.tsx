import { useEffect, useState } from "react";
import { ScrollText } from "lucide-react";
import { customFetch } from "@/lib/api-client/custom-fetch";

interface AuditLog {
  id: string;
  user_id: string | null;
  admin_id: string | null;
  action: string;
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
  created_at: string;
}

export default function AuditLogs() {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      const result = await customFetch<{ logs: AuditLog[] }>("/api/admin/membership/audit?limit=200");
      setLogs(result.logs);
    } catch {
      setError("Could not load audit logs.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  if (loading) return <p className="py-8 text-center text-sm text-slate-500">Loading audit logs...</p>;
  if (error) return <p className="mt-4 border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">{error}</p>;

  return (
    <section className="mt-6" aria-label="Membership audit logs">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ScrollText size={18} className="text-emerald-800" />
          <h3 className="text-lg font-black">Audit logs</h3>
        </div>
        <button type="button" onClick={() => void refresh()} className="text-xs font-bold text-emerald-800 hover:underline">Refresh</button>
      </div>
      <div className="mt-4 overflow-x-auto border border-slate-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-3">Time</th>
              <th className="px-4 py-3">Action</th>
              <th className="px-4 py-3">Admin</th>
              <th className="px-4 py-3">Change</th>
              <th className="px-4 py-3">Reason</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {logs.map((log) => (
              <tr key={log.id}>
                <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-500">{new Date(log.created_at).toLocaleString()}</td>
                <td className="px-4 py-3 font-semibold text-slate-900">{log.action}</td>
                <td className="px-4 py-3 text-xs text-slate-600">{log.admin_id ?? "—"}</td>
                <td className="px-4 py-3 text-xs text-slate-600">
                  {log.old_value || log.new_value ? `${log.old_value ?? "∅"} → ${log.new_value ?? "∅"}` : "—"}
                </td>
                <td className="px-4 py-3 text-xs text-slate-600">{log.reason ?? "—"}</td>
              </tr>
            ))}
            {logs.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-sm text-slate-500">No audit entries yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
