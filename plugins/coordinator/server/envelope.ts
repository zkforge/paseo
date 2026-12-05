/**
 * Reads the `<paseo-message …/>` markers Paseo appends to prompts it delivers on someone's
 * behalf (packages/server/src/server/agent/agent-messages/envelope.ts). A marker follows its body
 * and carries the body's `length`, so marker syntax a person types inside a body cannot forge one;
 * Paseo also marks a person's prompt that contains marker syntax.
 *
 * The coordinator uses the sender kind as a trust level (see trust.ts): a person's message can
 * direct it, a schedule the person set up is context, everything else is information.
 */

import { trustOfKind, type Trust } from "./trust.js";

export type MessageTrust = Trust;

export interface IncomingMessage {
  /** Paseo's message id when the prompt carried one. */
  paseoMessageId?: string;
  kind: string;
  trust: MessageTrust;
  text: string;
  sourceAgentId?: string;
  sourceAgentTitle?: string;
  /** For agent notifications: finished, errored, permission-required or closed. */
  event?: string;
}

const MARKER_START = "\n\n<paseo-message ";
const MARKER_PATTERN = /^<paseo-message((?:\s+[a-z-]+="[^"<>]*")+)\/>$/;

function unescapeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      default:
        return "'";
    }
  });
}

function parseAttributes(raw: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of raw.matchAll(/\s+([a-z-]+)="([^"<>]*)"/g)) {
    attributes.set(match[1]!, unescapeXml(match[2]!));
  }
  return attributes;
}

function toMessage(attributes: Map<string, string>, text: string): IncomingMessage {
  const kind = attributes.get("kind") ?? "user-message";
  return {
    paseoMessageId: attributes.get("message-id"),
    kind,
    trust: trustOfKind(kind),
    text,
    sourceAgentId: attributes.get("source-agent-id"),
    sourceAgentTitle: attributes.get("source-agent-title"),
    event: attributes.get("event"),
  };
}

function parseMarked(text: string): IncomingMessage[] | null {
  const messages: IncomingMessage[] = [];
  let rest = text.replace(/\n+$/, "");
  while (rest) {
    const markerStart = rest.lastIndexOf(MARKER_START);
    if (markerStart < 0) return null;
    const marker = MARKER_PATTERN.exec(rest.slice(markerStart + 2));
    if (!marker) return null;
    const attributes = parseAttributes(marker[1]!);
    const length = attributes.get("length");
    if (!length || !/^\d+$/.test(length)) return null;
    const bodyStart = markerStart - Number(length);
    if (bodyStart < 0) return null;
    messages.unshift(toMessage(attributes, rest.slice(bodyStart, markerStart)));
    rest = rest.slice(0, bodyStart).replace(/\n+$/, "");
  }
  return messages.length > 0 ? messages : null;
}

/** Splits one delivered prompt into its messages. Unmarked text is a person's message. */
export function parseIncoming(text: string): IncomingMessage[] {
  return parseMarked(text) ?? [{ kind: "user-message", trust: "principal", text }];
}
