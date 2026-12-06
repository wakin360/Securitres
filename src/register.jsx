import React from 'react';
import { createRoot } from 'react-dom/client';
import { InvitationRegistration } from './components/InvitationRegistration.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <InvitationRegistration />
  </React.StrictMode>,
);
