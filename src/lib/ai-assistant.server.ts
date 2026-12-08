import { createServerFn } from "@tanstack/react-start";
import type { AiAssistantRequest, AiAssistantResponse } from "./ai-types";

export const runAiAssistant = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) => raw as AiAssistantRequest)
  .handler(async ({ data }): Promise<AiAssistantResponse> => {
    const { AiInputSchema, executeAiCommand, verifyUserRequest } =
      await import("./ai-engine.server");
    await verifyUserRequest();
    const parsed = AiInputSchema.parse(data);
    return executeAiCommand(parsed);
  });
