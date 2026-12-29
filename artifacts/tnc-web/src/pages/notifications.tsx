import { useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { ArrowLeft, Bell, CheckCircle2, RefreshCw, XCircle } from "lucide-react";
import PageLoader from "@/components/PageLoader";
import { useSiteAuth } from "@/components/SiteAuthProvider";
import { customFetch, ApiError } from "@/lib/api-client/custom-fetch";
import { useToast } from "@/hooks/use-toast";

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export default function NotificationsPage() {
  const [, setLocation] = useLocation();
  const { session, access, loading } = useSiteAuth();
  const { toast } = useToast();
  const [subscribed, setSubscribed] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [vapidKey, setVapidKey] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (loading || !session) return;
    void loadStatus();
  }, [loading, session]);

  const loadStatus = useCallback(async () => {
    if (!session) return;
    try {
      const key = await customFetch<{ vapidPublicKey: string; configured: boolean }>("/api/push/vapid-public-key", {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      setVapidKey(key.vapidPublicKey ?? null);
      if (!key.configured) {
        setError("Push notifications are not configured on the server.");
      }
    } catch {
      // Ignore; subscription status is checked separately below.
    }
    // Check if already subscribed by inspecting a stored flag or just try subscribing idempotently.
    // We mark subscribed if a local flag exists from a previous successful subscribe.
    const saved = localStorage.getItem("tnc_push_subscribed");
    setSubscribed(saved === "1");
  }, [session, loading]);

  async function subscribe() {
    if (!session) return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      setError("Push notifications are not supported in this browser.");
      return;
    }
    if (!vapidKey) {
      setError("Push notification server key is not available.");
      return;
    }
    setSubscribing(true);
    setError("");
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey) as unknown as BufferSource,
      });
      const sub = subscription as unknown as { endpoint: string; keys: { p256dh: string; auth: string } };
      const { endpoint, keys } = sub;
      await customFetch(
        "/api/push/subscribe",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            endpoint,
            keys: { p256dh: keys.p256dh, auth: keys.auth },
            userAgent: navigator.userAgent,
          }),
        },
      );
      localStorage.setItem("tnc_push_subscribed", "1");
      setSubscribed(true);
      toast({ title: "Notifications enabled", description: "You'll receive exam reminders and new batch alerts." });
    } catch (cause) {
      const message = cause instanceof ApiError ? cause.message : "Could not enable notifications.";
      setError(message);
      toast({ title: "Could not enable notifications", description: message, variant: "destructive" });
    } finally {
      setSubscribing(false);
    }
  }

  async function unsubscribe() {
    if (!session) return;
    if (!("PushManager" in window)) return;
    setSubscribing(true);
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        await customFetch("/api/push/unsubscribe", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        });
        await subscription.unsubscribe();
      }
      localStorage.removeItem("tnc_push_subscribed");
      setSubscribed(false);
      toast({ title: "Notifications disabled", description: "You will no longer receive push alerts." });
    } catch (cause) {
      const message = cause instanceof ApiError ? cause.message : "Could not disable notifications.";
      toast({ title: "Could not disable notifications", description: message, variant: "destructive" });
    } finally {
      setSubscribing(false);
    }
  }

  if (loading || !session) return <PageLoader />;

  return (
    <div className="min-h-[80vh] bg-slate-50 px-4 py-8">
      <div className="max-w-lg mx-auto">
        <div className="flex items-center justify-between mb-8">
          <Link href="/" className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600 hover:text-slate-950">
            <ArrowLeft size={15} /> Back to home
          </Link>
        </div>

        <section className="border rounded-2xl p-6 shadow-sm {subscribed ? 'border-emerald-200 bg-emerald-50' : 'border-slate-200 bg-white'}">
          <div className="flex items-center gap-3 mb-4">
            <div className={`flex h-12 w-12 items-center justify-center rounded-full ${subscribed ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
              <Bell size={24} />
            </div>
            <div>
              <h2 className="text-lg font-black text-slate-950">Push notifications</h2>
              <p className="text-sm text-slate-500">Get exam reminders, new batch alerts, and result updates directly on your device.</p>
            </div>
          </div>

          {error && (
            <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">
              <XCircle size={16} className="mt-0.5 shrink-0" /> {error}
            </div>
          )}

          <button
            type="button"
            onClick={subscribed ? unsubscribe : subscribe}
            disabled={subscribing}
            className={`w-full py-3 px-4 rounded-lg text-sm font-semibold transition-colors ${
              subscribed
                ? "bg-white text-slate-900 border border-slate-200 hover:bg-slate-50 disabled:opacity-60"
                : "bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-60"
            }`}
            data-testid={subscribed ? "btn-disable-push" : "btn-enable-push"}
          >
            {subscribing ? (subscribed ? "Disabling…" : "Enabling…") : subscribed ? "Disable notifications" : "Enable notifications"}
          </button>

          {subscribed && (
            <p className="mt-3 text-xs text-emerald-600 flex items-center gap-1">
              <CheckCircle2 size={14} /> Active — you will receive alerts.
            </p>
          )}

          {!subscribed && !error && (
            <p className="mt-3 text-xs text-slate-500">Tap "Enable notifications" to allow TNC Nursing to send you alerts.</p>
          )}
        </section>

        <div className="mt-6 text-center">
          <p className="text-xs text-slate-400">
            Notifications require a service worker and a browser that supports the Push API.
          </p>
        </div>
      </div>
    </div>
  );
}
