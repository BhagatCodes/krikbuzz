import { AuthProvider, useAuth } from "./auth";
import { useLiveMatch } from "./useLiveMatch";
import NotFoundPage, { isKnownPath } from "./components/NotFoundPage";
import Scoreboard from "./components/Scoreboard";
import BallFeed from "./components/BallFeed";
import StatusBanner from "./components/StatusBanner";
import AuthPage from "./components/AuthPage";
import PredictionsPanel from "./components/PredictionsPanel";
import LeaderboardPanel from "./components/LeaderboardPanel";
import ChatPanel from "./components/ChatPanel";
import AskPanel from "./components/AskPanel";
import SummaryBar from "./components/SummaryBar";
import NotificationToggle from "./components/NotificationToggle";

function MatchCentre() {
  const { user, logout } = useAuth();
  const live = useLiveMatch("demo");

  return (
    <div className="mx-auto min-h-screen max-w-5xl px-3 pb-10 sm:px-4">
      <header className="flex items-center justify-between gap-3 py-4">
        <h1 className="text-xl font-black tracking-tight">
          Krikbuzz <span className="text-accent">Live</span>
        </h1>
        <div className="flex items-center gap-3 text-sm">
          <NotificationToggle matchId="demo" />
          <span className="hidden text-slate-400 sm:inline">
            {user?.name} <span className="text-slate-600">({user?.role})</span>
          </span>
          <button
            type="button"
            onClick={logout}
            className="rounded-md bg-panel px-3 py-1.5 font-semibold text-slate-300 ring-1 ring-line hover:bg-line focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
          >
            Log out
          </button>
        </div>
      </header>

      <div className="mb-4">
        <StatusBanner status={live.status} error={live.error} onRetry={live.refetch} />
      </div>

      {!live.match && live.status === "loading" ? (
        <div className="grid gap-4 md:grid-cols-2" aria-hidden="true">
          <div className="h-64 animate-pulse rounded-xl bg-panel ring-1 ring-line motion-reduce:animate-none" />
          <div className="h-64 animate-pulse rounded-xl bg-panel ring-1 ring-line motion-reduce:animate-none" />
          <div className="h-48 animate-pulse rounded-xl bg-panel ring-1 ring-line motion-reduce:animate-none" />
          <div className="h-48 animate-pulse rounded-xl bg-panel ring-1 ring-line motion-reduce:animate-none" />
          <div className="h-40 animate-pulse rounded-xl bg-panel ring-1 ring-line motion-reduce:animate-none" />
          <div className="h-40 animate-pulse rounded-xl bg-panel ring-1 ring-line motion-reduce:animate-none" />
        </div>
      ) : live.match ? (
        <>
          <SummaryBar matchId="demo" gameNo={live.match.gameNo} />
          <main className="grid gap-4 md:grid-cols-2">
            <Scoreboard match={live.match} balls={live.balls} status={live.status} />
            <BallFeed balls={live.balls} commentary={live.commentary} />
            <PredictionsPanel match={live.match} />
            <LeaderboardPanel entries={live.leaderboard} gameNo={live.match.gameNo} />
            <ChatPanel chat={live.chat} status={live.status} sendChat={live.sendChat} />
            <AskPanel ask={live.ask} />
          </main>
        </>
      ) : (
        <p role="alert" className="rounded-xl bg-wicket/10 p-6 text-center text-wicket ring-1 ring-wicket/40">
          {live.error ?? "Could not load the match."}
        </p>
      )}
    </div>
  );
}

function Gate() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div role="status" className="flex min-h-screen items-center justify-center text-slate-400">
        Loading Krikbuzz…
      </div>
    );
  }
  return user ? <MatchCentre /> : <AuthPage />;
}

export default function App() {
  // No router: the path is read from the URL once per load. A wrong URL shows
  // the 404 page before AuthProvider mounts (no pointless /auth/me call).
  const path = typeof window === "undefined" ? "/" : window.location.pathname;
  if (!isKnownPath(path)) return <NotFoundPage path={path} />;

  return (
    <AuthProvider>
      <Gate />
    </AuthProvider>
  );
}
