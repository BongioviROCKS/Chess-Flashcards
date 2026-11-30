type Workflow = 'auto' | 'manual';

let owner: Workflow | null = null;
let reservations = 0;

export function getAddConflict(workflow: Workflow): string | null {
  if (!owner || owner === workflow) return null;
  const name = owner === 'auto' ? 'Auto Add' : 'Manual Add';
  return `${name} is running. Wait for it to finish or cancel it from ${name}.`;
}

export function reserveAdd(workflow: Workflow): (() => void) | null {
  if (getAddConflict(workflow)) return null;
  owner = workflow;
  reservations += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reservations -= 1;
    if (!reservations) owner = null;
  };
}
