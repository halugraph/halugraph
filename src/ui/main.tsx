import { createRoot } from 'react-dom/client';
import { ThemeProvider, createTheme, CssBaseline, Button } from '@mui/material';
import { DockviewReact, type DockviewReadyEvent } from 'dockview-react';
import { ReactFlow } from '@xyflow/react';
import 'dockview-react/dist/styles/dockview.css';
import '@xyflow/react/dist/style.css';

function App() {
  return (
    <ThemeProvider theme={createTheme({ palette: { mode: 'dark' } })}>
      <CssBaseline />
      <Button>smoke</Button>
      <div style={{ height: 400 }}>
        <DockviewReact components={{ flow: () => <ReactFlow nodes={[]} edges={[]} /> }} onReady={(e: DockviewReadyEvent) => e.api.addPanel({ id: 'a', component: 'flow' })} />
      </div>
    </ThemeProvider>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
