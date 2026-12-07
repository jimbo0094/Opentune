export interface RealtimeNotifier {
  notifySync(
    userId: string,
    originDeviceId: string | undefined,
    payload: { scopes: string[]; latestSeq: number }
  ): void;
  notifyVault(
    userId: string,
    originDeviceId: string | undefined,
    payload: { slot: string; version: number; deleted?: boolean }
  ): void;
  disconnectGuestSession(guestSessionId: string, reason?: string): void;
  disconnectGuestPin(pinId: string, reason?: string): void;
  notifyGuestJoined(
    hostUserId: string,
    hostDeviceId: string,
    guest: { id: string; guestName: string; expiresAt: number }
  ): void;
}
