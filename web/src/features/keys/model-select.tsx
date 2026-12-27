import type { ModelRoute } from "../../lib/api";
import type { Model } from "../models/api";
import { resolveRequestedModel } from "./route-resolution";

export function ModelSelect({
  models,
  routes = [],
  value,
  onChange,
}: {
  models: Model[];
  routes?: ModelRoute[];
  value: string[];
  onChange: (models: string[]) => void;
}) {
  const all = value.includes("*");
  const choices = [
    ...new Set([...models.map((model) => model.model_id), ...value.filter((id) => id !== "*")]),
  ];
  const resolutions = new Map(
    choices.map((id) => [id, resolveRequestedModel(id, models, routes)] as const),
  );
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-3 font-medium">允许模型</legend>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={all}
          onChange={(event) => onChange(event.target.checked ? ["*"] : [])}
        />
        所有模型（*，含未来新增模型）
      </label>
      <div className="grid max-h-60 gap-3 overflow-auto border-t border-[var(--border-quiet)] pt-3 sm:grid-cols-2">
        {choices.length ? (
          choices.map((id) => {
            const resolution = resolutions.get(id);
            const redirected =
              resolution?.matchedRule && resolution.resolvedModel !== id ? resolution : null;
            return (
              <label className="flex items-start gap-2" key={id}>
                <input
                  className="mt-1 shrink-0"
                  type="checkbox"
                  checked={all || value.includes(id)}
                  disabled={all}
                  onChange={(event) =>
                    onChange(
                      event.target.checked
                        ? [...value, id]
                        : value.filter((selected) => selected !== id),
                    )
                  }
                />
                <span className="flex min-w-0 flex-col break-all">
                  <span>
                    {id}
                    {!models.some((model) => model.model_id === id) && (
                      <small className="muted">（已不在模型目录）</small>
                    )}
                  </span>
                  {redirected && (
                    <small className="muted">
                      {redirected.resolvedModel
                        ? `（模型路由解析为 ${redirected.resolvedModel}）`
                        : "（模型路由指向不可用的模型）"}
                    </small>
                  )}
                </span>
              </label>
            );
          })
        ) : (
          <p className="muted">尚无模型，可先创建模型或选择所有模型。</p>
        )}
      </div>
      <p className={value.length ? "muted" : "text-warning"}>
        {all
          ? "允许所有模型"
          : value.length
            ? `允许 ${value.length} 个模型`
            : "不允许任何模型（空选择 = 拒绝全部）"}
      </p>
    </fieldset>
  );
}
