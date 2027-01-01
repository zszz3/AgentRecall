import { Component, type ErrorInfo, type ReactElement, type ReactNode } from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { localize, type LanguageMode } from "../language";

interface PageErrorBoundaryProps {
  pageName: string;
  language: LanguageMode;
  resetKey?: string | number;
  children: ReactNode;
}

interface PageErrorBoundaryState {
  error: Error | null;
}

/**
 * Isolates rendering errors to a single top-level page so an unexpected value in an active
 * or pre-mounted view never blanks the entire desktop shell.
 */
export class PageErrorBoundary extends Component<PageErrorBoundaryProps, PageErrorBoundaryState> {
  state: PageErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PageErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[PageErrorBoundary:${this.props.pageName}]`, error, info.componentStack);
  }

  componentDidUpdate(previousProps: PageErrorBoundaryProps): void {
    if (this.state.error && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render(): ReactElement {
    if (!this.state.error) return <>{this.props.children}</>;
    const l = (en: string, zh: string) => localize(this.props.language, en, zh);
    return (
      <section className="page-error-boundary" role="alert">
        <div className="page-error-boundary-card">
          <AlertTriangle size={20} aria-hidden="true" />
          <h3>{l(`Something went wrong in ${this.props.pageName}`, `${this.props.pageName}渲染异常`)}</h3>
          <p>{this.state.error.message || l("An unexpected rendering error occurred.", "发生了意外的渲染错误。")}</p>
          <button type="button" className="control-btn" onClick={() => this.setState({ error: null })}>
            <RotateCw size={14} aria-hidden="true" />
            {l("Reload view", "重新加载视图")}
          </button>
        </div>
      </section>
    );
  }
}
