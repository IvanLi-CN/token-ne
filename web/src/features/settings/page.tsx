import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ErrorState, PageTitle, Spinner } from "../../components/primitives";
import { type AuthSettingsInput, settingsApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { errorMessage } from "../models/management";
import { buildAuthSettingsInput, describeAuthSettingsChanges } from "./auth-settings-form";
import { GeneralSettingsCard } from "./general-settings";
import { AuthBindingSection, AuthStatusGrid, OidcProviderSection } from "./provider-section";
import { handleSaveError, handleSaveSuccess, type SaveFlowContext } from "./save-flow";
import { SaveFooter } from "./save-footer";
import { UpstreamEgressCard } from "./upstream-egress";

export default function SettingsPage() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const formRef = useRef<HTMLFormElement>(null);
  const currentPasswordRef = useRef<HTMLInputElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const submittedChangeRef = useRef(false);
  const [oidcEnabled, setOidcEnabled] = useState(true);
  const [localLoginEnabled, setLocalLoginEnabled] = useState(true);
  const [clearSecret, setClearSecret] = useState(false);
  const [pendingSave, setPendingSave] = useState<AuthSettingsInput>();
  const [saveChanges, setSaveChanges] = useState<string[]>([]);
  const [saveConfirmError, setSaveConfirmError] = useState("");
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [saveNotice, setSaveNotice] = useState("");
  const settings = useQuery({
    queryKey: queryKeys.authSettings,
    queryFn: ({ signal }) => settingsApi.get(signal),
  });
  const saveContext: SaveFlowContext = {
    settings: settings.data,
    client,
    navigate,
    currentPasswordRef,
    submittedChangeRef,
    setSaveConflict,
    setSaveNotice,
    setSaveConfirmError,
    setSaveConfirmOpen,
    setPendingSave,
    refetch: () => void settings.refetch(),
  };
  const save = useMutation({
    mutationFn: settingsApi.update,
    onSuccess: (value) => handleSaveSuccess(value, saveContext),
    onError: (error) => handleSaveError(error, saveContext),
  });
  const test = useMutation({
    mutationFn: settingsApi.test,
  });
  const bind = useMutation({
    mutationFn: settingsApi.bindStart,
    onSuccess: (value) => window.location.assign(value.authorization_url),
  });
  useEffect(() => {
    if (settings.data) {
      setOidcEnabled(settings.data.oidc_enabled);
      setLocalLoginEnabled(settings.data.local_login_enabled);
      setClearSecret(false);
    }
  }, [settings.data]);
  useEffect(() => {
    // The field is disabled while the mutation is pending, so focus it only after it settles.
    if (save.isPending || !saveConfirmError.startsWith("当前密码")) return;
    currentPasswordRef.current?.focus();
  }, [save.isPending, saveConfirmError]);
  const providerLocked = !localLoginEnabled;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings.data || save.isPending) return;
    setSaveConflict(false);
    setSaveNotice("");
    save.reset();
    submittedChangeRef.current = false;
    const data = new FormData(event.currentTarget);
    const body = buildAuthSettingsInput(settings.data, data, clearSecret);
    const changes = describeAuthSettingsChanges(settings.data, body);
    submittedChangeRef.current = changes.length > 0;
    if (changes.length > 0) {
      setPendingSave(body);
      setSaveChanges(changes);
      setSaveConfirmError("");
      setSaveConfirmOpen(true);
      return;
    }
    save.mutate(body);
  }
  function confirmSave() {
    if (!pendingSave || save.isPending || saveConflict) return;
    if (saveChanges.includes("关闭本地登录")) {
      const password = currentPasswordRef.current?.value ?? "";
      if (!password) {
        setSaveConfirmError("当前密码不能为空，请重新输入。");
        currentPasswordRef.current?.focus();
        return;
      }
      setSaveConfirmError("");
      save.mutate({ ...pendingSave, current_password: password });
      return;
    }
    setSaveConfirmError("");
    save.mutate(pendingSave);
  }
  function runTest() {
    const form = formRef.current;
    if (!form) return;
    const data = new FormData(form);
    const issuer = String(data.get("issuer_url") ?? "").trim();
    if (!issuer) return;
    test.reset();
    test.mutate({
      issuer_url: issuer,
      client_id: String(data.get("client_id") ?? "").trim() || null,
    });
  }
  function handleSaveConfirmOpenChange(open: boolean) {
    setSaveConfirmOpen(open);
    if (!open) {
      setPendingSave(undefined);
      setSaveConfirmError("");
      if (currentPasswordRef.current) currentPasswordRef.current.value = "";
      save.reset();
    }
  }
  function clearSession() {
    client.clear();
    void navigate("/login", { replace: true });
  }
  if (settings.isPending) {
    return <Spinner label="正在加载认证设置" />;
  }
  if (settings.isError || !settings.data) {
    return (
      <ErrorState
        message={errorMessage(settings.error) ?? "认证设置加载失败"}
        onRetry={() => void settings.refetch()}
      />
    );
  }
  const value = settings.data;
  const requiresCurrentPassword = saveChanges.includes("关闭本地登录");
  const canBind = Boolean(value.oidc_enabled && value.issuer_url && value.client_id);
  return (
    <>
      <PageTitle title="设置" />
      {params.get("oidc") === "bound" && (
        <p className="px-1 py-2 text-sm text-[var(--success)]" role="status">
          OIDC 身份绑定成功。
        </p>
      )}
      {params.get("oidc") === "bind_failed" && (
        <p className="px-1 py-2 text-sm text-[var(--error)]" role="alert">
          OIDC 身份绑定失败，请检查 provider 配置后重试。
        </p>
      )}
      <GeneralSettingsCard />
      <UpstreamEgressCard />
      <section className="surface-card" aria-labelledby="auth-settings">
        <div className="panel-heading">
          <div>
            <h2 id="auth-settings">认证设置</h2>
            <p className="muted">
              OIDC、本地登录与会话。绑定前 OIDC 登录不可用；关闭本地登录前请先验证 OIDC 登录。
            </p>
          </div>
        </div>
        <AuthStatusGrid value={value} />
        <form key={value.revision} ref={formRef} onSubmit={submit} className="flex flex-col">
          <OidcProviderSection
            value={value}
            oidcEnabled={oidcEnabled}
            onOidcEnabledChange={setOidcEnabled}
            localLoginEnabled={localLoginEnabled}
            onLocalLoginEnabledChange={setLocalLoginEnabled}
            providerLocked={providerLocked}
            clearSecret={clearSecret}
            onClearSecretChange={setClearSecret}
            secretRef={secretRef}
            test={test}
            onTest={runTest}
          />
          <AuthBindingSection
            value={value}
            canBind={canBind}
            bind={bind}
            onBind={() => bind.mutate()}
          />
          <SaveFooter
            savePending={save.isPending}
            saveError={save.error}
            saveConflict={saveConflict}
            saveNotice={saveNotice}
            saveChanges={saveChanges}
            saveConfirmOpen={saveConfirmOpen}
            saveConfirmError={saveConfirmError}
            requiresCurrentPassword={requiresCurrentPassword}
            currentPasswordRef={currentPasswordRef}
            onSaveConfirmOpenChange={handleSaveConfirmOpenChange}
            onSaveConfirmErrorChange={setSaveConfirmError}
            onConfirmSave={confirmSave}
            onSessionCleared={clearSession}
          />
        </form>
      </section>
    </>
  );
}
