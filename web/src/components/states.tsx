import type { ReactNode } from "react";
import { Button } from "./button";

export interface EmptyStateProps {
  title: string;
  /** Detail under the title. */
  children?: ReactNode;
  action?: ReactNode;
}

/** What a list or page shows when it has nothing to show. */
export function EmptyState({ title, children, action }: EmptyStateProps) {
  return (
    <div className="k-empty">
      <p>{title}</p>
      {children !== undefined && <div>{children}</div>}
      {action !== undefined && <div>{action}</div>}
    </div>
  );
}

export interface LoadingStateProps {
  label?: string | undefined;
}

/** A calm, static loading line that screen readers announce. */
export function LoadingState({ label = "Loading…" }: LoadingStateProps) {
  return (
    <p className="k-loading" role="status">
      {label}
    </p>
  );
}

export interface ErrorStateProps {
  title?: string | undefined;
  message: string;
  onRetry?: (() => void) | undefined;
}

/** A failure, announced as an alert, with "Try again" when the caller can retry. */
export function ErrorState({ title = "Something went wrong", message, onRetry }: ErrorStateProps) {
  return (
    <div className="k-error-state" role="alert">
      <p>
        <strong>{title}</strong>
      </p>
      <p>{message}</p>
      {onRetry !== undefined && (
        <Button variant="secondary" size="sm" onClick={() => onRetry()}>
          Try again
        </Button>
      )}
    </div>
  );
}
