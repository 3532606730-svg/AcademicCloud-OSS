import { useLanguage } from "./i18n-react.tsx";

export function LoadingRows() {
  const { t } = useLanguage();
  return <div className="loading-rows" role="status"><span /><span /><span /><span className="visually-hidden">{t("shared.loadingItems")}</span></div>;
}
