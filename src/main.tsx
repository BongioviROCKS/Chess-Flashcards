import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { replaceCards } from './data/cardStore';

const root = ReactDOM.createRoot(document.getElementById('root')!);

async function refreshCards() {
  try {
    const cards = await window.cards?.readAll?.();
    if (cards) replaceCards(cards);
  } catch (error) {
    console.warn('Could not load the saved cards.', error);
  }
}

function renderApp() {
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}

void refreshCards().then(renderApp);

if (import.meta.hot) {
  import.meta.hot.on('cards:data-changed', () => {
    if (window.cards?.readAll) void refreshCards().then(renderApp);
    else location.reload();
  });
}
