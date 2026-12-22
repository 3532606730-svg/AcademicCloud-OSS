import {SparklesIcon} from "./icons.tsx";
import {useAssistantBroker} from "./assistant-context.tsx";

export function AssistantButton({zh,selected=false,className="tt-btn tt-assistant"}:{zh:boolean;selected?:boolean;className?:string}) {
  const broker=useAssistantBroker();
  if (!broker?.available) return null;
  const t=(cn:string,en:string)=>zh ? cn : en;
  return <button type="button" className={className} data-assistant-return="" data-destination="assistant"
          aria-label={t("AI 助手","AI assistant")} aria-keyshortcuts="Alt+J" aria-pressed={selected ? undefined : broker.presentation!=="closed"}
          title={t("AI 助手","AI assistant")+" (Alt+J)"} onMouseDown={event=>event.preventDefault()}
          onClick={event=>{
            if (selected && broker.presentation!=="closed") {
              broker.ask({focusOnly:true,send:false});
              return;
            }
            if (broker.presentation==="closed" && broker.context.module==="reader" && broker.context.manuscriptId &&
                event.currentTarget.closest(".tt-word-shell")) event.currentTarget.focus({preventScroll:true});
            broker.setPresentation(broker.presentation==="closed"?"dock":"closed");
          }}>
          <SparklesIcon size={15}/>{!selected ? t("AI 助手","AI assistant") : t("问 AI","Ask AI")}
        </button>;
}
