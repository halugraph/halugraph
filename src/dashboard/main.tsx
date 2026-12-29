/** Dashboard entry point (built by Vite into dist/dashboard, served by the gateway at /_/dash/; spec §13.2). */
import { createRoot } from 'react-dom/client';
import { DashboardApp } from './App';
import { browserEnv } from './env';
import { pageBackStack } from './phone/back';

const root = document.getElementById('root');
if (!root) throw new Error('halugraph: #root element missing from the dashboard page');
pageBackStack().start();
createRoot(root).render(<DashboardApp env={browserEnv()} />);
