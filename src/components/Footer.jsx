import React from 'react';
import { Link } from 'react-router-dom';
import { useData } from '../context/DataContext.jsx';

export default function Footer() {
  const { settings } = useData();
  return (
    <footer className="footer">
      <div className="footer-grid">
        <div className="f-col">
          <h3>{settings.storeName}</h3>
          <p>
            {settings.heroSubheading}
          </p>
        </div>
        <div className="f-col">
          <h4>Quick Links</h4>
          <ul>
            <li><Link to="/catalog">Catalog</Link></li>
            <li><Link to="/track">Track Order</Link></li>
            <li><Link to="/about">About Us</Link></li>
            <li><Link to="/policies">Policies</Link></li>
            <li><Link to="/privacy">Privacy Policy</Link></li>
            <li><Link to="/terms">Terms &amp; Conditions</Link></li>
            <li><Link to="/cancellation-refund">Cancellation &amp; Refund</Link></li>
            <li><Link to="/shipping-exchange">Shipping &amp; Exchange</Link></li>
            <li><Link to="/contact">Contact</Link></li>
          </ul>
        </div>
        <div className="f-col">
          <h4>Stay Connected</h4>
          <p>Follow us on social media for new drops and offers.</p>
          <div className="socials">
            <span>Follow us on Instagram</span>
          </div>
        </div>
      </div>
      <div className="footer-bottom">
        <p>Payment methods: UPI · Credit/Debit Cards · Cash on Delivery</p>
        <p>© {new Date().getFullYear()} {settings.storeName}. All rights reserved.</p>
      </div>
    </footer>
  );
}