export interface User {
  id: string;
  email: string;
  name: string;
  role: "fan" | "admin";
}

export interface AuthResponse {
  token: string;
  user: User;
}

export interface MatchState {
  id: string;
  title: string;
  venue: string;
  status: string;
  teams: { batting: string; bowling: string };
  gameNo: number;
  score: { runs: number; wickets: number };
  overs: string;
  legalBalls: number;
  maxLegalBalls: number;
  runRate: number;
  currentOver: number;
  openOver: number;
  maxOvers: number;
  striker: string;
  nonStriker: string;
  bowler: string;
  lastCompletedOver: number;
  lastOverRuns: number;
  ballsThisGame: number;
  seq: number;
  paused: boolean;
  inningsDone: boolean;
  nextBallAt: string | null;
}

export interface Wicket {
  player: string;
  how: string;
  fielder?: string;
}

export interface Ball {
  seq: number;
  gameNo: number;
  over: number;
  ballInOver: number;
  legal: boolean;
  batsman: string;
  nonStriker: string;
  bowler: string;
  runs: number;
  extra: string | null;
  extraRuns: number;
  totalRuns: number;
  wicket: Wicket | null;
  ts: string;
}

export interface BallMsg extends Ball {
  type: "ball";
  sentAt: number;
}

export interface CommentaryMsg {
  type: "commentary";
  seq: number;
  text: string;
  fallback?: boolean;
}

/** Commentary as stored in the live hook (keeps the fallback flag). */
export interface CommentaryItem {
  text: string;
  fallback?: boolean;
}

export interface ReadyMsg {
  type: "ready";
  matchId: string;
  lastSeq: number;
}

export interface LeaderboardEntry {
  userId: string;
  name: string;
  points: number;
  predictions: number;
  exact: number;
}

export interface LeaderboardMsg {
  type: "leaderboard";
  entries: LeaderboardEntry[];
}

export interface ChatMsg {
  type: "chat";
  id: string;
  userId: string;
  name: string;
  text: string;
  ts: string;
}

export type WsMsg = BallMsg | CommentaryMsg | ReadyMsg | LeaderboardMsg | ChatMsg | { type: "error"; message: string };

export type Bucket = "0-5" | "6-10" | "11+";

export interface Prediction {
  over: number;
  bucket: Bucket;
  innings: number;
}

export interface PredictionResult {
  over: number;
  bucket: Bucket;
  points?: number;
}

export interface AskResponse {
  answer: string;
}

export interface ChatItem {
  id: string;
  userId: string;
  name: string;
  text: string;
  ts: string;
}
