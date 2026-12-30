import type { ImageContent, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AcpImageContent } from "@juanbenjumea/pi-agent-runtime/acp";

/** Image forms Vibe's ACP boundary accepts. Other blocks keep their established text rendering. */
export const ACP_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
/** Vibe limits encoded images to 10 MiB, which is 7.5 MiB after base64 decoding. */
export const MAX_ACP_IMAGE_BYTES = (10 * 1024 * 1024 * 3) / 4;
export const MAX_ACP_IMAGES_PER_PROMPT = 8;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function canonicalBase64(data: string): boolean {
  return data.length % 4 === 0 && BASE64.test(data);
}

function decodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

/**
 * Convert one Pi image to ACP's wire shape when Vibe can accept it.
 *
 * Invalid base64, unsupported media types and oversized images keep their
 * established text rendering instead of making Vibe reject the whole prompt
 * before it starts. The caller counts those omissions for disclosure.
 */
export function toAcpImage(block: ImageContent): AcpImageContent | undefined {
  if (!ACP_IMAGE_MIME_TYPES.has(block.mimeType)) return undefined;
  if (!canonicalBase64(block.data)) return undefined;
  if (decodedBytes(block.data) > MAX_ACP_IMAGE_BYTES) return undefined;
  return { type: "image", data: block.data, mimeType: block.mimeType };
}

/** Image blocks from one message, in transcript order. */
function acpImagesFromContent(content: Message["content"]): AcpImageContent[] {
  if (typeof content === "string") return [];
  return content.flatMap((block) => (block.type === "image" ? toAcpImage(block) ?? [] : []));
}

/**
 * Images carried by exactly the messages a prompt renders.
 *
 * Vibe accepts at most eight per prompt. A replayed transcript can hold more,
 * and the newest are the ones the conversation is about; the rest keep their
 * text placeholders.
 */
export function acpImagesFromMessages(messages: readonly Message[]): AcpImageContent[] {
  return messages
    .filter((message) => message.role === "user" || message.role === "toolResult")
    .flatMap((message) => acpImagesFromContent(message.content))
    .slice(-MAX_ACP_IMAGES_PER_PROMPT);
}

export function acpImagesFromToolResult(result: ToolResultMessage): AcpImageContent[] {
  return acpImagesFromMessages([result]);
}
