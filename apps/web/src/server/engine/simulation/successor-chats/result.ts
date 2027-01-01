/** Exact status and JSON body for a provisioning result; only the route serializes it. */
export interface ProvisioningResult {
  status: number;
  body: unknown;
}

export function provisioningOk(body: unknown, status: number): ProvisioningResult {
  return { status, body };
}

export function provisioningError(code: string, message: string, status: number): ProvisioningResult {
  return { status, body: { error: { code, message } } };
}
