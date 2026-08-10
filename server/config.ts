export interface ListenConfig {
  host: string;
  port: number;
}

export function readListenConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ListenConfig {
  const parsedPort = Number.parseInt(environment.PORT ?? "3000", 10);

  return {
    host: environment.HOST ?? "127.0.0.1",
    port:
      Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65_535
        ? parsedPort
        : 3000,
  };
}

