/** UI entry point (built by Vite into dist/ui). */
import 'dockview-react/dist/styles/dockview.css';
import '@xyflow/react/dist/style.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { bootstrap } from './bootstrap';

bootstrap();

const root = document.getElementById('root');
if (!root) throw new Error('vibegraph: #root element missing from index.html');
createRoot(root).render(<App />);
