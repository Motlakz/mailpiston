/**
 * The dashboard's page container. The movement is `page-in` in dashboard.css:
 * each block fades in as it arrives, so a skeleton gives way to its content
 * instead of being swapped for it. CSS, so it needs no script to run.
 */
export function PageTransition({ children }: { children: React.ReactNode }) {
  return (
    <div className="dashboard-page flex min-w-0 flex-1 flex-col gap-6">
      {children}
    </div>
  );
}
