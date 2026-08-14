import type { Server as HttpServer } from "node:http";
import type { Server as IOServer } from "socket.io";

export function setupMaster(
  httpServer: HttpServer,
  opts?: { loadBalancingMethod?: "random" | "round-robin" | "least-connection" },
): void;

export function setupWorker(io: IOServer): void;
