import React from 'react';
import { createRoot } from 'react-dom/client';
import { PasswordReset } from './components/PasswordReset.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <PasswordReset />
  </React.StrictMode>,
);
