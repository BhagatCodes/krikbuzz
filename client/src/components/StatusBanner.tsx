interface Props {
  status: string;
  error: string | null;
  onRetry(): void;
}

/** Loading / error / reconnecting states (M7). */
export default function StatusBanner({ status, error, onRetry }: Props) {
  if (status === "loading") {
    return (
      <div role="status" className="flex items-center gap-2 rounded-lg bg-panel px-3 py-2 text-sm text-slate-400 ring-1 ring-line">
        <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent motion-reduce:animate-none" aria-hidden="true" />
        Loading match…
      </div>
    );
  }

  if (status === "reconnecting" || status === "connecting") {
    return (
      <div role="status" className="flex items-center gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-300 ring-1 ring-amber-500/30">
        <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-400" aria-hidden="true" />
        Connection lost - reconnecting and catching up on missed balls…
      </div>
    );
  }

  if (status === "error" || error) {
    return (
      <div role="alert" className="flex items-center justify-between gap-3 rounded-lg bg-wicket/10 px-3 py-2 text-sm text-wicket ring-1 ring-wicket/40">
        <span>{error ?? "Something went wrong loading the match."}</span>
        <button
          type="button"
          onClick={onRetry}
          className="rounded-md bg-wicket/20 px-3 py-1 font-semibold text-white hover:bg-wicket/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-wicket"
        >
          Retry
        </button>
      </div>
    );
  }

  return null;
}
