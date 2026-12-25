import { EventEmitter } from "events";
import { IBall } from "./models/ball";

export interface BallEvent {
  matchId: string;
  ball: IBall;
  /** True when this delivery completed an over (prediction scoring trigger). */
  overCompleted: boolean;
  /** True when this delivery ended the innings. */
  gameEnded: boolean;
  /** Over index that just completed (valid when overCompleted). */
  completedOver: number;
  /** Runs including extras in the completed over (valid when overCompleted). */
  completedOverRuns: number;
}

/**
 * In-process event bus. Phase 3 layers Redis pub/sub on top so any instance
 * can broadcast; side-effect consumers (commentary, prediction scoring)
 * subscribe here.
 */
class Bus extends EventEmitter {
  emitBall(e: BallEvent): void {
    this.emit("ball", e);
  }

  onBall(cb: (e: BallEvent) => void): () => void {
    this.on("ball", cb);
    return () => this.off("ball", cb);
  }
}

export const bus = new Bus();
bus.setMaxListeners(500);
