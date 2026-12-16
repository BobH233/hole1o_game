// Public entry for the friend-room online client (lobby UI + WebSocket session + sync core).
// Main flow integration guide: docs/online-client.md

export {
  OnlineSession,
  SessionCredentialStore,
  MemoryCredentialStore,
  RECONNECT_GRACE_MS,
  RECONNECT_STORAGE_KEY,
} from './net/session';
export type {
  OnlineClientOptions,
  OnlineDisplayFrame,
  OnlineRoundInfo,
  ReconnectCredential,
  CredentialStore,
} from './net/session';

export { LobbyUI } from './lobby/LobbyUI';
export type { LobbyUIOptions } from './lobby/LobbyUI';
export type { LobbyController } from './lobby/controller';
export {
  HOLE_COLORS,
  MAX_SEATS,
  ROOM_CODE_LENGTH,
  NAME_MAX_LENGTH,
  PROFILE_STORAGE_KEY,
  buildInviteLink,
  parseInviteCode,
  sanitizeRoomCode,
  buildResultView,
  canHostStart,
  assignRanks,
  loadProfile,
  saveProfile,
} from './lobby/model';
export type {
  LobbyViewState,
  RoomView,
  MemberView,
  OnlineResultView,
  ResultRowView,
  PlayerProfile,
  OnlinePhase,
  ConnectionState,
} from './lobby/model';

export { WsTransport, resolveWsUrl, defaultSocketFactory } from './net/transport';
export type { SocketFactory, SocketLike, WsTransportOptions, TransportCallbacks, TransportCloseInfo } from './net/transport';
export { InputScheduler } from './net/input';
export type { ScheduledInput, InputReason, InputSchedulerOptions } from './net/input';
export { errorTextFromServer, isTerminalReconnectError, mapRoomState, resultViewFromMatchResult, mapNetEvents, buildSimState } from './net/worldView';
export type { OnlineMapInfo, OnlineSeatInfo } from './net/worldView';

export { LocalPredictor, stepMotion, replayMotion, normalizeMove, DEFAULT_PHYSICS } from './sync/predict';
export type { MoveInput, MotionState, PhysicsConfig, AuthoritativeMotion, PredictorOptions, PredictorDiagnostics, CorrectionMode } from './sync/predict';
export { PoseTrack } from './sync/interpolate';
export type { PoseSample, Pose, PoseTrackOptions, PoseEvaluation } from './sync/interpolate';
export { RttClock } from './sync/clock';
export type { RttSample, RttClockOptions } from './sync/clock';
