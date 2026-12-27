import { codeScenarios, type CodeScenario } from '../../fixtures/code'
import { CodePreview } from '../../fixtures/CodePreview'
import { definePreviewPage } from '../preview-page'

export default definePreviewPage<CodeScenario>({
  id: 'coding',
  place: 'main',
  data: { view: { section: 'tools' } },
  scenarios: Object.fromEntries(Object.entries(codeScenarios).map(([name, data]) => [name, { data: { ...data, backLabel: data.backLabel ?? '首页' }, open: data.projectsOpen === false ? '我的项目' : undefined }])),
  draw: (scenario, { openFeatures, back, notify }) => <CodePreview scenario={scenario} openFeatures={openFeatures} back={scenario.backLabel ? { ...back, label: scenario.backLabel } : back} onNotify={notify} />,
})
