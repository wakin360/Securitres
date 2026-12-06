import React from 'react';
import { createRoot } from 'react-dom/client';
import { AdminConsole } from './components/AdminConsole.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <AdminConsole />
  </React.StrictMode>,
);
