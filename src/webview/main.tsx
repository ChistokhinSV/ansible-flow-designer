import '@xyflow/react/dist/style.css';
import '@vscode/codicons/dist/codicon.css';
import './styles/index.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { Boundary } from './Boundary';

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <Boundary>
      <App />
    </Boundary>,
  );
