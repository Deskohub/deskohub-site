import { AdminCliSessionRpcs } from "@deskohub/workspace-rpc";

export const AdminCliSessionRpcHandlers = AdminCliSessionRpcs.toLayer(AdminCliSessionRpcs.of({}));
