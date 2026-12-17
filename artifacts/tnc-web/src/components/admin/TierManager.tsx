import { useEffect, useState } from "react";
import { Layers, Pencil, Plus, Trash2, X } from "lucide-react";
import { customFetch } from "@/lib/api-client/custom-fetch";

interface Tier {
  id: string;
  name: string;
  description: string;
  duration_hours: number;
  shortening_steps: number;
  is_active: boolean;
  is_default: boolean;
}

export default function TierManager() {
  const [tiers, setTiers] = useState<Tier[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<Tier | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [durationHours, setDurationHours] = useState("12");
  const [steps, setSteps] = useState("2");
  const [isActive, setIsActive] = useState(true);
  const [isDefault, setIsDefault] = useState(false);

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      const result = await customFetch<{ tiers: Tier[] }>("/api/admin/membership/tiers");
      setTiers(result.tiers);
    } catch {
      setError("Could not load verification tiers.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  function openCreate() {
    setEditing(null);
    setCreating(true);
    setName("");
    setDescription("");
    setDurationHours("12");
    setSteps("2");
    setIsActive(true);
    setIsDefault(false);
    setError("");
  }

  function openEdit(tier: Tier) {
    setEditing(tier);
    setCreating(false);
    setName(tier.name);
    setDescription(tier.description);
    setDurationHours(String(tier.duration_hours));
    setSteps(String(tier.shortening_steps));
    setIsActive(tier.is_active);
    setIsDefault(tier.is_default);
    setError("");
  }

  function closeForm() {
    setEditing(null);
    setCreating(false);
  }

  async function save() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const payload = {
        name,
        description,
        durationHours: Number(durationHours),
        shorteningSteps: Number(steps),
        isActive,
        isDefault,
      };
      if (editing) {
        await customFetch(`/api/admin/membership/tiers/${encodeURIComponent(editing.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        setNotice("Tier updated.");
      } else {
        await customFetch("/api/admin/membership/tiers", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        setNotice("Tier created.");
      }
      closeForm();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the tier.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleActive(tier: Tier) {
    setBusy(true);
    setError("");
    try {
      await customFetch(`/api/admin/membership/tiers/${encodeURIComponent(tier.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ isActive: !tier.is_active }),
      });
      await refresh();
    } catch {
      setError("Could not update the tier.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(tier: Tier) {
    if (!window.confirm(`Delete the "${tier.name}" tier? This only works if it has no verification history.`)) return;
    setBusy(true);
    setError("");
    try {
      await customFetch(`/api/admin/membership/tiers/${encodeURIComponent(tier.id)}`, { method: "DELETE" });
      setNotice("Tier deleted.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the tier.");
    } finally {
      setBusy(false);
    }
  }

  const formOpen = creating || editing !== null;

  return (
    <section className="mt-6" aria-label="Verification tier management">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Layers size={18} className="text-emerald-800" />
          <h3 className="text-lg font-black">Verification tiers</h3>
        </div>
        <button type="button" onClick={openCreate} className="inline-flex items-center gap-1.5 bg-emerald-800 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-900">
          <Plus size={14} /> Add tier
        </button>
      </div>

      {error && <p className="mt-3 border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">{error}</p>}
      {notice && <p className="mt-3 border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900" role="status">{notice}</p>}

      {formOpen && (
        <div className="mt-4 border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-bold">{editing ? "Edit tier" : "New tier"}</h4>
            <button type="button" onClick={closeForm} aria-label="Close" className="p-1 text-slate-500 hover:text-slate-900"><X size={16} /></button>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-600">Name
              <input value={name} onChange={(event) => setName(event.target.value)} maxLength={60} className="mt-1 block w-full border border-slate-300 px-3 py-2 text-sm font-normal text-slate-900 outline-none focus:border-emerald-700" />
            </label>
            <label className="text-xs font-semibold text-slate-600">Access duration (hours)
              <input type="number" min="1" max="8760" value={durationHours} onChange={(event) => setDurationHours(event.target.value)} className="mt-1 block w-full border border-slate-300 px-3 py-2 text-sm font-normal text-slate-900 outline-none focus:border-emerald-700" />
            </label>
            <label className="text-xs font-semibold text-slate-600">Shortening steps
              <input type="number" min="1" max="20" value={steps} onChange={(event) => setSteps(event.target.value)} className="mt-1 block w-full border border-slate-300 px-3 py-2 text-sm font-normal text-slate-900 outline-none focus:border-emerald-700" />
            </label>
            <label className="text-xs font-semibold text-slate-600">Description
              <input value={description} onChange={(event) => setDescription(event.target.value)} maxLength={300} className="mt-1 block w-full border border-slate-300 px-3 py-2 text-sm font-normal text-slate-900 outline-none focus:border-emerald-700" />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-5">
            <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={isActive} onChange={(event) => setIsActive(event.target.checked)} /> Active</label>
            <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={isDefault} onChange={(event) => setIsDefault(event.target.checked)} /> Default tier</label>
            <button type="button" disabled={busy} onClick={() => void save()} className="ml-auto bg-emerald-800 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-900 disabled:opacity-50">{busy ? "Saving…" : "Save tier"}</button>
          </div>
        </div>
      )}

      {loading ? <p className="py-8 text-center text-sm text-slate-500">Loading tiers...</p> : (
        <div className="mt-4 overflow-x-auto border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Tier</th>
                <th className="px-4 py-3">Duration</th>
                <th className="px-4 py-3">Steps</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {tiers.map((tier) => (
                <tr key={tier.id}>
                  <td className="px-4 py-3">
                    <span className="font-semibold text-slate-900">{tier.name}</span>
                    {tier.is_default && <span className="ml-2 bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-emerald-800">Default</span>}
                    {tier.description && <p className="mt-0.5 text-xs text-slate-500">{tier.description}</p>}
                  </td>
                  <td className="px-4 py-3 text-slate-700">{tier.duration_hours}h</td>
                  <td className="px-4 py-3 text-slate-700">{tier.shortening_steps}</td>
                  <td className="px-4 py-3">
                    <span className={`px-2 py-0.5 text-xs font-bold uppercase ${tier.is_active ? "bg-emerald-100 text-emerald-800" : "bg-slate-200 text-slate-600"}`}>{tier.is_active ? "Active" : "Disabled"}</span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-2">
                      <button type="button" disabled={busy} onClick={() => openEdit(tier)} className="inline-flex items-center gap-1 border border-slate-300 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"><Pencil size={12} /> Edit</button>
                      <button type="button" disabled={busy} onClick={() => void toggleActive(tier)} className="border border-slate-300 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">{tier.is_active ? "Disable" : "Enable"}</button>
                      <button type="button" disabled={busy} onClick={() => void remove(tier)} className="inline-flex items-center gap-1 border border-red-200 px-2.5 py-1.5 text-xs font-bold text-red-800 hover:bg-red-50 disabled:opacity-50"><Trash2 size={12} /></button>
                    </div>
                  </td>
                </tr>
              ))}
              {tiers.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-sm text-slate-500">No tiers configured.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
