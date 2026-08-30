export const REMOTE_LAUNCH_PROTOCOL_VERSION = 1;
export const REMOTE_LAUNCH_TICKET_FRAGMENT_KEY = "remote-launch-ticket";
export const REMOTE_LAUNCH_TICKET_MINT_PATH = "/auth/remote-launch-ticket";
export const REMOTE_LAUNCH_TICKET_REDEEM_PATH =
  "/auth/remote-launch-ticket/redeem";
export const REMOTE_LAUNCH_QUERY_KEY = "remoteLaunch";
export const REMOTE_LAUNCH_TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const REMOTE_LAUNCH_CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface RemoteLaunchMaterial {
  readonly version: typeof REMOTE_LAUNCH_PROTOCOL_VERSION;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly ticket: string;
  readonly expiresAt: number;
}

export type RemoteLaunchDescription = RemoteLaunchMaterial;
