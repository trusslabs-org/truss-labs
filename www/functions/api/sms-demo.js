import { handleSmsDemoRequest } from "../../src/lib/sms-lead.mjs";

/**
 * Cloudflare Pages Function handler for POST /api/sms-demo.
 *
 * @param {{ request: Request; env: Record<string, unknown> }} context
 * @returns {Promise<Response>}
 */
export async function onRequestPost(context) {
  return handleSmsDemoRequest(context.request, context.env);
}

/**
 * Fallback handler so non-POST methods receive 405 with `Allow: POST`.
 *
 * @param {{ request: Request; env: Record<string, unknown> }} context
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  return handleSmsDemoRequest(context.request, context.env);
}
