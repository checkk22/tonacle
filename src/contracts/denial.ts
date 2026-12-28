const opaqueDenialBrand: unique symbol = Symbol("OpaquePermissionDenied");

/**
 * Sole constructible MCP/JSON-RPC denial shape.
 * Any other object is not assignable to OpaquePermissionDenied.
 */
export type OpaquePermissionDenied = {
  readonly code: -32000;
  readonly message: "PERMISSION_DENIED";
  readonly data: { readonly code: "PERMISSION_DENIED" };
  readonly [opaqueDenialBrand]: true;
};

function deepFreeze<T extends object>(value: T): T {
  for (const key of Reflect.ownKeys(value)) {
    const child = Reflect.get(value, key);
    if (child && typeof child === "object") deepFreeze(child as object);
  }
  return Object.freeze(value);
}

export const OPAQUE_PERMISSION_DENIED: OpaquePermissionDenied = deepFreeze({
  code: -32000,
  message: "PERMISSION_DENIED",
  data: { code: "PERMISSION_DENIED" },
  [opaqueDenialBrand]: true,
});

/** Only factory — returns the frozen opaque denial. */
export function permissionDenied(): OpaquePermissionDenied {
  return OPAQUE_PERMISSION_DENIED;
}

/** Public JSON-RPC `error` view (brand erased for wire equality with the harness). */
export type OpaquePermissionDeniedWire = {
  readonly code: -32000;
  readonly message: "PERMISSION_DENIED";
  readonly data: { readonly code: "PERMISSION_DENIED" };
};

/** Fresh copy each call — mutations of the result cannot touch the frozen constant. */
export function toWireDenial(
  denial: OpaquePermissionDenied,
): OpaquePermissionDeniedWire {
  return {
    code: denial.code,
    message: denial.message,
    data: { code: denial.data.code },
  };
}
