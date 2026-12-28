import {
  OPAQUE_PERMISSION_DENIED,
  permissionDenied,
  type OpaquePermissionDenied,
} from "../denial.js";

const ok: OpaquePermissionDenied = permissionDenied();
void ok;
void OPAQUE_PERMISSION_DENIED;

const forged = {
  code: -32000 as const,
  message: "PERMISSION_DENIED" as const,
  data: { code: "PERMISSION_DENIED" as const },
};

// @ts-expect-error non-branded object is not assignable to OpaquePermissionDenied
const bad: OpaquePermissionDenied = forged;
void bad;

const otherShape = {
  code: -32000 as const,
  message: "domain health denied" as const,
  data: { code: "PERMISSION_DENIED" as const },
};

// @ts-expect-error distinctive denial message is not OpaquePermissionDenied
const bad2: OpaquePermissionDenied = otherShape;
void bad2;
