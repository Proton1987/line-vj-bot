import { render } from 'preact';
import './styles/liff.css';
import { App } from './App';
import { initEngine } from './audio/engine';
import { initLiff } from './liff';
import { loadHistory } from './state/store';

loadHistory();
initEngine();
render(<App />, document.getElementById('app')!);
void initLiff();