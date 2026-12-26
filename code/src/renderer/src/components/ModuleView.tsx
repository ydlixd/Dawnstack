import { FlowPage } from './FlowPage'
import { TeamPage } from './TeamPage'
import { ModuleHead } from './ModuleHead'
import { EnginesPage } from '../pages/EnginesPage'
import { ModelsPage } from '../pages/ModelsPage'
import { RecordsPage } from '../pages/RecordsPage'
import { SettingsPage } from '../pages/SettingsPage'
import { StatsPage } from '../pages/StatsPage'
import { NotificationsPage } from '../pages/NotificationsPage'
import { GroupChatPage } from '../pages/GroupChatPage'
import { BotPage } from '../pages/BotPage'
import type { NavKey } from '../stores/ui.store'

export function ModuleView({ nav, onNavigate }: { nav: NavKey; onNavigate: (nav: NavKey) => void }): React.JSX.Element {
  if (nav === 'bot') return <BotPage />
  if (nav === 'engines') return <EnginesPage onNavigate={(n) => onNavigate(n)} />
  if (nav === 'models') return <ModelsPage />
  if (nav === 'group') return <GroupChatPage />
  if (nav === 'records') return <RecordsPage onNavigate={(n) => onNavigate(n)} />
  if (nav === 'stats') return <StatsPage onNavigate={(n) => onNavigate(n)} />
  if (nav === 'settings') return <SettingsPage />
  if (nav === 'notify') return <NotificationsPage onNavigate={(n) => onNavigate(n)} />
  // 知识库节点已屏蔽：'kb' 分支不再渲染 KbPage（页面文件保留，入口不可达）。
  if (nav === 'team') {
    return (
      <main className="module">
        <ModuleHead kicker="工作台 / 协作" title="协作" sub="团队、共享会话、只读分享与多端同步。" />
        <div className="module-body">
          <TeamPage onNavigate={(n) => onNavigate(n)} />
        </div>
      </main>
    )
  }
  if (nav === 'flow') {
    return (
      <main className="module">
        <ModuleHead
          kicker="工作台 / 编排"
          title="编排"
          sub="把多个 Agent 串成一条可执行的工作流。选择模板、编排节点、运行并回看每一步。"
        />
        <div className="module-body wf-module-body">
          <FlowPage />
        </div>
      </main>
    )
  }
  return <EnginesPage onNavigate={(n) => onNavigate(n)} />
}
