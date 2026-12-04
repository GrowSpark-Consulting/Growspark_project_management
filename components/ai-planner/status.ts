/** How each plan status is shown (list and plan pages). */
export const STATUS_LABEL: Record<string, { label: string; className: string }> = {
  generating: { label: 'Generating', className: 'bg-blue-100 text-blue-800' },
  ready: { label: 'Ready for review', className: 'bg-amber-100 text-amber-900' },
  failed: { label: 'Stopped', className: 'bg-red-100 text-red-800' },
  creating: { label: 'Creating tasks', className: 'bg-blue-100 text-blue-800' },
  created: { label: 'Tasks created', className: 'bg-green-100 text-green-800' },
  discarded: { label: 'Discarded', className: 'bg-gray-100 text-gray-600' },
};
