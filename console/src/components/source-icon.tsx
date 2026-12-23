import {
  Database,
  MemoryStick,
  Workflow,
  Server,
  Globe,
  Cpu,
  ListOrdered,
} from "lucide-react";
export function SourceIcon({
  type,
  size = 22,
}: {
  type: string;
  size?: number;
}) {
  const Icon = ["mysql", "postgresql", "clickhouse"].includes(type)
    ? Database
    : type === "redis"
      ? MemoryStick
      : type === "worker"
        ? Workflow
        : ["rabbitmq", "bullmq"].includes(type)
          ? ListOrdered
          : type === "http"
            ? Globe
            : type === "process"
              ? Cpu
              : Server;
  return <Icon size={size} strokeWidth={1.7} />;
}
