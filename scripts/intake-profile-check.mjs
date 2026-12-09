export function compareIntakeProfile(expectedRouteId, expectedContract, binding) {
  const { routeId, lifecycle, paused, contract, contractDigest } = binding;
  const issues = [];
  if (routeId === expectedRouteId && contract) {
    const emitted = new Map(expectedContract.fields.map((field) => [field.name, field]));
    const allowed = new Map(contract.fields.map((field) => [field.name, field]));
    for (const { name, type, maxBytes } of emitted.values()) {
      const target = allowed.get(name);
      if (!target) issues.push({ field: name, reason: 'missing_field' });
      else if (target.type !== type) issues.push({ field: name, reason: 'type_mismatch', preset: type, route: target.type });
      else if (type === 'string' && target.maxBytes < maxBytes) {
        issues.push({ field: name, reason: 'smaller_byte_limit', preset: maxBytes, route: target.maxBytes });
      }
    }
    for (const { name, required } of allowed.values()) {
      if (required && !emitted.get(name)?.required) issues.push({ field: name, reason: 'extra_required_field' });
    }
  }

  let status = contract === null ? 'unrestricted' : issues.length ? 'partial' : 'covered';
  if (routeId !== expectedRouteId) status = 'route_mismatch';
  else if (lifecycle !== 'active') status = 'inactive';
  return { status, expectedRouteId, routeId, lifecycle, paused, contractDigest, issues };
}
