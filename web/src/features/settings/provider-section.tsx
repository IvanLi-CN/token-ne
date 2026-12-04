import type { RefObject } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Button, StatusBadge, Switch } from "../../components/primitives";
import type { AuthSettings, AuthTestResult } from "../../lib/api";
import { errorMessage, Field } from "../models/management";
import { sourceText } from "./auth-settings-form";

export function AuthStatusGrid({ value }: { value: AuthSettings }) {
  return (
    <div className="grid gap-4 px-6 pb-6 sm:grid-cols-2 lg:grid-cols-4">
      <div>
        <span className="section-label">OIDC</span>
        <p>
          <StatusBadge tone={value.oidc_enabled ? "success" : "neutral"}>
            {value.oidc_enabled ? "已启用" : "未启用"}
          </StatusBadge>
        </p>
      </div>
      <div>
        <span className="section-label">身份绑定</span>
        <p>
          <StatusBadge tone={value.binding ? "success" : "warning"}>
            {value.binding ? "已绑定" : "未绑定"}
          </StatusBadge>
        </p>
      </div>
      <div>
        <span className="section-label">本地登录</span>
        <p>
          <StatusBadge tone={value.local_login_enabled ? "success" : "warning"}>
            {value.local_login_enabled ? "启用" : "关闭"}
          </StatusBadge>
        </p>
      </div>
      <div>
        <span className="section-label">会话 TTL</span>
        <p className="tabular-nums">{Math.round(value.session_ttl_hours / 24)} 天</p>
      </div>
    </div>
  );
}

type TestState = {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data?: AuthTestResult;
};

type OidcProviderSectionProps = {
  value: AuthSettings;
  oidcEnabled: boolean;
  onOidcEnabledChange: (next: boolean) => void;
  localLoginEnabled: boolean;
  onLocalLoginEnabledChange: (next: boolean) => void;
  providerLocked: boolean;
  clearSecret: boolean;
  onClearSecretChange: (next: boolean) => void;
  secretRef: RefObject<HTMLInputElement | null>;
  test: TestState;
  onTest: () => void;
};

export function OidcProviderSection({
  value,
  oidcEnabled,
  onOidcEnabledChange,
  localLoginEnabled,
  onLocalLoginEnabledChange,
  providerLocked,
  clearSecret,
  onClearSecretChange,
  secretRef,
  test,
  onTest,
}: OidcProviderSectionProps) {
  return (
    <section className="border-t border-[var(--border-quiet)]" aria-labelledby="oidc-provider">
      <div className="panel-heading">
        <div>
          <h2 id="oidc-provider">OIDC Provider</h2>
          <p className="muted">
            当前部署只支持一个 Provider。测试连接只验证 discovery，不验证 secret 或登录。
          </p>
        </div>
      </div>
      <div className="grid gap-5 px-6 pb-6 sm:grid-cols-2">
        <div className="flex items-center justify-between gap-3">
          <span>启用 OIDC 登录</span>
          <Switch checked={oidcEnabled} label="启用 OIDC 登录" onChange={onOidcEnabledChange} />
          {oidcEnabled && <input type="hidden" name="oidc_enabled" value="on" />}
        </div>
        <div className="flex items-center justify-between gap-3">
          <span>允许本地用户名/密码登录</span>
          <Switch
            checked={localLoginEnabled}
            label="允许本地用户名/密码登录"
            onChange={onLocalLoginEnabledChange}
          />
          {localLoginEnabled && <input type="hidden" name="local_login_enabled" value="on" />}
        </div>
        {providerLocked && (
          <>
            <input type="hidden" name="issuer_url" value={value.issuer_url ?? ""} />
            <input type="hidden" name="client_id" value={value.client_id ?? ""} />
            <input type="hidden" name="scopes" value={value.scopes.join(" ")} />
          </>
        )}
        <Field label="Issuer URL" hint={`来源：${sourceText(value, "issuer_url")}`}>
          <input
            className="input rounded-xl"
            name="issuer_url"
            type="url"
            defaultValue={value.issuer_url ?? ""}
            placeholder="https://auth.example.com"
            disabled={providerLocked}
          />
        </Field>
        <Field label="Client ID" hint={`来源：${sourceText(value, "client_id")}`}>
          <input
            className="input rounded-xl"
            name="client_id"
            defaultValue={value.client_id ?? ""}
            disabled={providerLocked}
          />
        </Field>
        <Field
          label="Client secret"
          hint={
            value.client_secret_configured
              ? "已配置。留空保持不变；填写则替换。"
              : "尚未配置。首次保存时写入数据库。"
          }
        >
          <input
            ref={secretRef}
            className="input rounded-xl"
            name="client_secret"
            type="password"
            autoComplete="new-password"
            disabled={providerLocked || clearSecret}
          />
        </Field>
        {value.client_secret_configured && (
          <div className="flex items-center justify-between gap-3">
            <span>清除已配置的 client secret</span>
            <Switch
              checked={clearSecret}
              label="清除已配置的 client secret"
              disabled={providerLocked}
              onChange={(next) => {
                onClearSecretChange(next);
                if (next && secretRef.current) secretRef.current.value = "";
              }}
            />
          </div>
        )}
        <Field label="Scopes" hint="空白分隔；必须包含 openid。">
          <input
            className="input rounded-xl"
            name="scopes"
            defaultValue={value.scopes.join(" ")}
            disabled={providerLocked}
          />
        </Field>
        <Field label="会话 TTL（天）" hint="允许 1–90 天；保存后当前会话会失效。">
          <input
            className="input rounded-xl"
            name="session_ttl_days"
            type="number"
            min={1}
            max={90}
            step={1}
            defaultValue={Math.round(value.session_ttl_hours / 24)}
          />
        </Field>
        <p className="muted text-xs sm:col-span-2">
          关闭本地登录前，请确认 OIDC
          已启用且身份已绑定，并先在无痕窗口完成一次登录；如需恢复，请在服务器执行{" "}
          <code>api auth local-login enable</code>。
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-quiet)] px-6 py-4">
        <Button
          type="button"
          variant="secondary"
          onClick={onTest}
          disabled={providerLocked || test.isPending}
        >
          {test.isPending ? "测试中…" : "测试连接"}
        </Button>
        {test.isError && (
          <span className="field-error" role="alert">
            discovery 失败：{errorMessage(test.error)}
          </span>
        )}
        {test.data && !test.isError && (
          <span className={test.data.ok ? "text-[var(--success)]" : "field-error"} role="status">
            {test.data.ok
              ? `discovery 成功：${test.data.discovery?.issuer}${test.data.warnings?.length ? `；${test.data.warnings.join("；")}` : ""}`
              : `discovery 失败：${test.data.error?.message ?? test.data.error?.code}`}
          </span>
        )}
      </div>
    </section>
  );
}

type BindState = {
  isPending: boolean;
  isError: boolean;
  error: unknown;
};

type AuthBindingSectionProps = {
  value: AuthSettings;
  canBind: boolean;
  bind: BindState;
  onBind: () => void;
};

export function AuthBindingSection({ value, canBind, bind, onBind }: AuthBindingSectionProps) {
  return (
    <section className="border-t border-[var(--border-quiet)]" aria-labelledby="auth-binding">
      <div className="panel-heading">
        <div>
          <h2 id="auth-binding">OIDC 身份绑定</h2>
          <p className="muted">
            绑定使用 Authelia 的 issuer 与 subject；未绑定时 OIDC 登录不可用。
          </p>
        </div>
        <ConfirmDialog
          trigger={
            <Button type="button" variant="secondary" disabled={!canBind || bind.isPending}>
              {bind.isPending ? "处理中…" : value.binding ? "重新绑定" : "绑定 OIDC 身份"}
            </Button>
          }
          title={value.binding ? "重新绑定 OIDC 身份？" : "绑定 OIDC 身份？"}
          description="将打开 Authelia 重新认证，并把新的 issuer 与 subject 绑定到当前管理员。重新绑定会使其他会话失效。"
          pending={bind.isPending}
          error={bind.isError ? errorMessage(bind.error) : undefined}
          confirmLabel={value.binding ? "继续重新绑定" : "继续绑定"}
          onConfirm={onBind}
        />
      </div>
      <dl className="grid gap-3 px-6 pb-6 text-sm sm:grid-cols-2">
        <div>
          <dt className="section-label">Issuer</dt>
          <dd className="break-all">{value.binding?.issuer ?? "未绑定"}</dd>
        </div>
        <div>
          <dt className="section-label">Subject</dt>
          <dd className="break-all font-mono">{value.binding?.subject ?? "未绑定"}</dd>
        </div>
      </dl>
    </section>
  );
}
