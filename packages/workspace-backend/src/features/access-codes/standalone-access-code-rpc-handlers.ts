import { StandaloneAccessCodeRpcs } from "@deskohub/workspace-rpc";

export const StandaloneAccessCodeRpcHandlers = StandaloneAccessCodeRpcs.toLayer(StandaloneAccessCodeRpcs.of({}));
